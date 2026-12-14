import sys
import os
from PyQt6.QtWidgets import (
    QApplication, QMainWindow, QWidget, QVBoxLayout, QHBoxLayout,
    QTabWidget, QLabel, QLineEdit, QTextEdit, QPushButton,
    QTableWidget, QTableWidgetItem, QHeaderView, QComboBox,
    QFileDialog, QCheckBox, QProgressBar, QMessageBox,
    QGroupBox, QSplitter
)
from PyQt6.QtCore import Qt, QThread, pyqtSignal

from database import init_db, get_download_history, get_configured_sites
from cookies_manager import save_cookies, get_cookies_list, modify_cookies, remove_cookies, import_cookies_from_string, get_site_cookies_by_key
from downloader import GalleryDLDownloader, YTDLPDownloader, batch_download
from proxy_manager import configure_proxy, get_current_proxy, validate_proxy_config
from site_manager import refresh_supported_sites, get_sites_by_tool, get_all_supported_sites, get_display_name


class DownloadThread(QThread):
    progress = pyqtSignal(str)
    finished = pyqtSignal(dict)
    
    def __init__(self, urls, tool_type, output_dir, cookies, options, site_key=None, use_proxy=False):
        super().__init__()
        self.urls = urls
        self.tool_type = tool_type
        self.output_dir = output_dir
        self.cookies = cookies
        self.options = options
        self.site_key = site_key
        self.use_proxy = use_proxy
        self._interrupted = False
    
    def stop(self):
        self._interrupted = True
    
    def run(self):
        self.progress.emit(f"Starting batch download with {self.tool_type}...")
        
        progress_callback = self.options.get('progress_callback')
        
        def wrapped_progress(msg):
            if progress_callback:
                progress_callback(msg)
            self.progress.emit(msg)
        
        self.options['progress_callback'] = wrapped_progress
        
        results = []
        
        if self.tool_type == 'gallery-dl':
            downloader = GalleryDLDownloader()
        elif self.tool_type == 'yt-dlp':
            downloader = YTDLPDownloader()
        else:
            self.finished.emit({'success': False, 'error': f"Unknown tool type: {self.tool_type}", 'results': []})
            return
        
        for url in self.urls:
            url = url.strip()
            if not url:
                continue
            
            if self._interrupted:
                self.progress.emit("下载已取消")
                break
            
            history_id = add_download_history(url, self.tool_type)
            self.progress.emit(f"正在处理: {url}")
            
            url_cookies = self.cookies
            url_use_proxy = self.use_proxy
            if not url_cookies and self.site_key:
                url_cookies, _, url_use_proxy = get_site_cookies_by_key(self.site_key)
            
            result = downloader.download(url, output_dir=self.output_dir, cookies=url_cookies, use_proxy=url_use_proxy, **self.options)
            
            if result['success']:
                update_download_status(history_id, 'completed', output_path=self.output_dir)
                self.progress.emit(f"完成: {url}")
            else:
                update_download_status(history_id, 'failed', error_message=result.get('error'))
                self.progress.emit(f"失败: {url} - {result.get('error', '')}")
            
            results.append({
                'url': url,
                'success': result['success'],
                'error': result.get('error'),
                'output_dir': result.get('output_dir')
            })
        
        if self._interrupted:
            self.finished.emit({'success': False, 'error': '下载已取消', 'results': results})
        else:
            self.finished.emit({'success': all(r['success'] for r in results), 'results': results})


class LoginTab(QWidget):
    def __init__(self):
        super().__init__()
        self.init_ui()
        self.load_cookies()
        self.load_sites()
    
    def init_ui(self):
        layout = QVBoxLayout()
        
        form_layout = QHBoxLayout()
        
        left_panel = QWidget()
        left_layout = QVBoxLayout(left_panel)
        
        left_layout.addWidget(QLabel("搜索站点:"))
        self.site_search = QLineEdit()
        self.site_search.setPlaceholderText("输入站点名称或key搜索...")
        self.site_search.textChanged.connect(self.filter_sites)
        left_layout.addWidget(self.site_search)
        
        left_layout.addWidget(QLabel("选择站点:"))
        self.site_combobox = QComboBox()
        self.site_combobox.currentIndexChanged.connect(self.on_site_changed)
        left_layout.addWidget(self.site_combobox)
        
        left_layout.addWidget(QLabel("Cookies:"))
        self.cookies_input = QTextEdit()
        self.cookies_input.setPlaceholderText("请输入cookies字符串或JSON格式...\n\n示例1 (字符串):\nsession_id=abc123; user_token=xyz789\n\n示例2 (JSON):\n[{\"name\":\"session_id\",\"value\":\"abc123\"}]")
        left_layout.addWidget(self.cookies_input)
        
        self.use_proxy_checkbox = QCheckBox("使用代理")
        left_layout.addWidget(self.use_proxy_checkbox)
        
        button_layout = QHBoxLayout()
        self.add_button = QPushButton("添加")
        self.add_button.clicked.connect(self.add_cookies)
        button_layout.addWidget(self.add_button)
        
        self.update_button = QPushButton("更新")
        self.update_button.clicked.connect(self.update_cookies)
        button_layout.addWidget(self.update_button)
        
        self.delete_button = QPushButton("删除")
        self.delete_button.clicked.connect(self.delete_cookies)
        button_layout.addWidget(self.delete_button)
        
        self.refresh_sites_button = QPushButton("刷新站点列表")
        self.refresh_sites_button.clicked.connect(self.refresh_sites)
        button_layout.addWidget(self.refresh_sites_button)
        
        left_layout.addLayout(button_layout)
        
        right_panel = QWidget()
        right_layout = QVBoxLayout(right_panel)
        
        right_layout.addWidget(QLabel("已保存的Cookies:"))
        self.cookies_table = QTableWidget()
        self.cookies_table.setColumnCount(5)
        self.cookies_table.setHorizontalHeaderLabels(["ID", "站点Key", "站点名称", "使用代理", "创建时间"])
        self.cookies_table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        self.cookies_table.cellClicked.connect(self.on_table_click)
        right_layout.addWidget(self.cookies_table)
        
        form_layout.addWidget(left_panel, 1)
        form_layout.addWidget(right_panel, 1)
        
        layout.addLayout(form_layout)
        self.setLayout(layout)
    
    def load_sites(self):
        self.all_sites = get_all_supported_sites()
        self.filter_sites(self.site_search.text())
    
    def filter_sites(self, search_text):
        self.site_combobox.clear()
        search_text = search_text.lower()
        for site_key, site_name, tool_type in self.all_sites:
            if search_text in site_key.lower() or search_text in site_name.lower():
                self.site_combobox.addItem(f"{site_name} ({tool_type})", (site_key, site_name, tool_type))
    
    def refresh_sites(self):
        count = refresh_supported_sites()
        self.load_sites()
        QMessageBox.information(self, "成功", f"已刷新 {count} 个支持的站点")
    
    def load_cookies(self):
        self.cookies_table.setRowCount(0)
        cookies_list = get_cookies_list()
        for i, row in enumerate(cookies_list):
            self.cookies_table.insertRow(i)
            self.cookies_table.setItem(i, 0, QTableWidgetItem(str(row[0])))
            self.cookies_table.setItem(i, 1, QTableWidgetItem(row[1]))
            self.cookies_table.setItem(i, 2, QTableWidgetItem(row[2]))
            self.cookies_table.setItem(i, 3, QTableWidgetItem("是" if row[4] else "否"))
            self.cookies_table.setItem(i, 4, QTableWidgetItem(row[5]))
    
    def add_cookies(self):
        index = self.site_combobox.currentIndex()
        if index < 0:
            QMessageBox.warning(self, "警告", "请选择站点")
            return
        
        site_key, site_name, _ = self.site_combobox.itemData(index)
        cookies_text = self.cookies_input.toPlainText().strip()
        
        if not cookies_text:
            QMessageBox.warning(self, "警告", "请输入cookies内容")
            return
        
        parsed_cookies = import_cookies_from_string(cookies_text)
        if not parsed_cookies:
            QMessageBox.warning(self, "警告", "无法解析cookies格式")
            return
        
        use_proxy = self.use_proxy_checkbox.isChecked()
        save_cookies(site_key, site_name, parsed_cookies, use_proxy)
        QMessageBox.information(self, "成功", f"Cookies保存成功 ({site_name})")
        self.load_cookies()
        self.clear_inputs()
    
    def on_site_changed(self, index):
        if index >= 0:
            site_key, site_name, _ = self.site_combobox.itemData(index)
            cookies, _, use_proxy = get_site_cookies_by_key(site_key)
            if cookies:
                cookie_str = '; '.join([f'{k}={v}' for k, v in cookies.items()])
                self.cookies_input.setPlainText(cookie_str)
            else:
                self.cookies_input.clear()
            self.use_proxy_checkbox.setChecked(use_proxy)
    
    def on_table_click(self, row, column):
        cookie_id = int(self.cookies_table.item(row, 0).text())
        site_key = self.cookies_table.item(row, 1).text()
        site_name = self.cookies_table.item(row, 2).text()
        
        cookies_list = get_cookies_list()
        for row_data in cookies_list:
            if row_data[0] == cookie_id:
                for i in range(self.site_combobox.count()):
                    data = self.site_combobox.itemData(i)
                    if data and data[0] == site_key:
                        self.site_combobox.setCurrentIndex(i)
                        break
                self.cookies_input.setPlainText(row_data[3])
                self.use_proxy_checkbox.setChecked(row_data[4])
                break
    
    def update_cookies(self):
        if not self.cookies_table.selectedItems():
            QMessageBox.warning(self, "警告", "请先选择要更新的记录")
            return
        
        row = self.cookies_table.currentRow()
        cookie_id = int(self.cookies_table.item(row, 0).text())
        index = self.site_combobox.currentIndex()
        
        if index < 0:
            QMessageBox.warning(self, "警告", "请选择站点")
            return
        
        site_key, site_name, _ = self.site_combobox.itemData(index)
        cookies_text = self.cookies_input.toPlainText().strip()
        
        if not cookies_text:
            QMessageBox.warning(self, "警告", "请输入cookies内容")
            return
        
        parsed_cookies = import_cookies_from_string(cookies_text)
        if not parsed_cookies:
            QMessageBox.warning(self, "警告", "无法解析cookies格式")
            return
        
        use_proxy = self.use_proxy_checkbox.isChecked()
        modify_cookies(cookie_id, site_key, site_name, parsed_cookies, use_proxy)
        QMessageBox.information(self, "成功", "Cookies更新成功")
        self.load_cookies()
    
    def delete_cookies(self):
        if not self.cookies_table.selectedItems():
            QMessageBox.warning(self, "警告", "请先选择要删除的记录")
            return
        
        row = self.cookies_table.currentRow()
        cookie_id = int(self.cookies_table.item(row, 0).text())
        
        reply = QMessageBox.question(self, "确认", "确定要删除这条记录吗?",
                                     QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No)
        if reply == QMessageBox.StandardButton.Yes:
            remove_cookies(cookie_id)
            QMessageBox.information(self, "成功", "Cookies删除成功")
            self.load_cookies()
            self.clear_inputs()
    
    def clear_inputs(self):
        self.site_combobox.setCurrentIndex(-1)
        self.cookies_input.clear()


class DownloadTab(QWidget):
    def __init__(self):
        super().__init__()
        self.init_ui()
        self.selected_cookies = None
        self.selected_site_key = None
    
    def init_ui(self):
        layout = QVBoxLayout()
        
        tool_layout = QHBoxLayout()
        tool_layout.addWidget(QLabel("下载工具:"))
        self.tool_combobox = QComboBox()
        self.tool_combobox.addItems(["gallery-dl", "yt-dlp"])
        self.tool_combobox.currentIndexChanged.connect(self.on_tool_changed)
        tool_layout.addWidget(self.tool_combobox)
        
        tool_layout.addWidget(QLabel("输出目录:"))
        self.output_dir_input = QLineEdit()
        self.output_dir_input.setText(os.path.expanduser("~/Downloads"))
        tool_layout.addWidget(self.output_dir_input)
        
        self.browse_button = QPushButton("浏览")
        self.browse_button.clicked.connect(self.browse_output_dir)
        tool_layout.addWidget(self.browse_button)
        
        layout.addLayout(tool_layout)
        
        site_search_layout = QHBoxLayout()
        site_search_layout.addWidget(QLabel("搜索站点:"))
        self.site_search = QLineEdit()
        self.site_search.setPlaceholderText("输入站点名称搜索...")
        self.site_search.textChanged.connect(self.filter_sites)
        site_search_layout.addWidget(self.site_search)
        
        self.show_configured_only = QCheckBox("仅显示已配置")
        self.show_configured_only.stateChanged.connect(self.load_sites_to_combobox)
        site_search_layout.addWidget(self.show_configured_only)
        
        layout.addLayout(site_search_layout)
        
        cookies_layout = QHBoxLayout()
        cookies_layout.addWidget(QLabel("选择站点(自动使用对应Cookies):"))
        self.site_combobox = QComboBox()
        self.site_combobox.addItem("自动检测", None)
        self.load_sites_to_combobox()
        self.site_combobox.currentIndexChanged.connect(self.on_site_changed)
        cookies_layout.addWidget(self.site_combobox)
        
        self.refresh_sites_button = QPushButton("刷新")
        self.refresh_sites_button.clicked.connect(self.load_sites_to_combobox)
        cookies_layout.addWidget(self.refresh_sites_button)
        
        layout.addLayout(cookies_layout)
        
        url_group = QGroupBox("下载URLs")
        url_layout = QVBoxLayout(url_group)
        self.urls_input = QTextEdit()
        self.urls_input.setPlaceholderText("请输入要下载的URL，每行一个...\n\n示例:\nhttps://example.com/gallery/123\nhttps://example.com/gallery/456")
        url_layout.addWidget(self.urls_input)
        layout.addWidget(url_group)
        
        options_group = QGroupBox("下载选项")
        options_layout = QHBoxLayout(options_group)
        
        options_layout.addWidget(QLabel("格式:"))
        self.format_input = QLineEdit()
        self.format_input.setPlaceholderText("如: bestvideo+bestaudio/best")
        options_layout.addWidget(self.format_input)
        
        options_layout.addWidget(QLabel("合并格式:"))
        self.merge_input = QLineEdit()
        self.merge_input.setPlaceholderText("如: mp4")
        options_layout.addWidget(self.merge_input)
        
        options_layout.addWidget(QLabel("间隔(秒):"))
        self.sleep_input = QLineEdit()
        self.sleep_input.setPlaceholderText("如: 1-3")
        options_layout.addWidget(self.sleep_input)
        
        options_layout.addWidget(QLabel("下载范围:"))
        self.range_input = QLineEdit()
        self.range_input.setPlaceholderText("如: 1-30，默认不限制")
        options_layout.addWidget(self.range_input)
        
        self.skip_existing_checkbox = QCheckBox("跳过已下载文件")
        self.skip_existing_checkbox.setChecked(True)
        options_layout.addWidget(self.skip_existing_checkbox)
        
        layout.addWidget(options_group)
        
        button_layout = QHBoxLayout()
        self.download_button = QPushButton("开始下载")
        self.download_button.clicked.connect(self.start_download)
        button_layout.addWidget(self.download_button)
        
        self.stop_button = QPushButton("停止")
        self.stop_button.setEnabled(False)
        self.stop_button.clicked.connect(self.stop_download)
        button_layout.addWidget(self.stop_button)
        
        layout.addLayout(button_layout)
        
        self.progress_bar = QProgressBar()
        self.progress_bar.setVisible(False)
        layout.addWidget(self.progress_bar)
        
        self.log_output = QTextEdit()
        self.log_output.setReadOnly(True)
        self.log_output.setPlaceholderText("下载日志将显示在这里...")
        layout.addWidget(self.log_output)
        
        self.setLayout(layout)
    
    def load_sites_to_combobox(self):
        tool_type = self.tool_combobox.currentText()
        
        if self.show_configured_only.isChecked():
            configured_sites = get_configured_sites()
            self.all_sites = [(site_key, site_name, tool_type or tool) for site_key, site_name, tool in configured_sites]
        else:
            self.all_sites = [(site_key, site_name, tool) for site_key, site_name, tool in get_sites_by_tool(tool_type)]
        
        self.filter_sites(self.site_search.text())
    
    def filter_sites(self, search_text):
        current_text = self.site_combobox.currentText()
        self.site_combobox.clear()
        self.site_combobox.addItem("自动检测", None)
        
        search_text = search_text.lower()
        for site_key, site_name, _ in self.all_sites:
            if search_text in site_key.lower() or search_text in site_name.lower():
                self.site_combobox.addItem(site_name, site_key)
        
        if current_text != "自动检测":
            index = self.site_combobox.findText(current_text)
            if index >= 0:
                self.site_combobox.setCurrentIndex(index)
    
    def on_tool_changed(self, index):
        self.load_sites_to_combobox()
    
    def on_site_changed(self, index):
        self.selected_site_key = self.site_combobox.itemData(index)
        if self.selected_site_key:
            self.selected_cookies, _, self.use_proxy = get_site_cookies_by_key(self.selected_site_key)
        else:
            self.selected_cookies = None
    
    def browse_output_dir(self):
        dir_path = QFileDialog.getExistingDirectory(self, "选择输出目录")
        if dir_path:
            self.output_dir_input.setText(dir_path)
    
    def start_download(self):
        urls = [u.strip() for u in self.urls_input.toPlainText().split('\n') if u.strip()]
        tool_type = self.tool_combobox.currentText()
        output_dir = self.output_dir_input.text().strip()
        
        if not urls:
            QMessageBox.warning(self, "警告", "请输入至少一个URL")
            return
        
        if not output_dir:
            QMessageBox.warning(self, "警告", "请选择输出目录")
            return
        
        if not os.path.exists(output_dir):
            try:
                os.makedirs(output_dir)
            except Exception as e:
                QMessageBox.warning(self, "警告", f"无法创建目录: {str(e)}")
                return
        
        options = {}
        format_value = self.format_input.text().strip()
        if format_value:
            options['format'] = format_value
        
        merge_value = self.merge_input.text().strip()
        if merge_value:
            options['merge_output_format'] = merge_value
        
        sleep_value = self.sleep_input.text().strip()
        if sleep_value:
            options['sleep'] = sleep_value
        
        range_value = self.range_input.text().strip()
        if range_value:
            options['range'] = range_value
        
        options['skip_existing'] = self.skip_existing_checkbox.isChecked()
        options['progress_callback'] = self.on_progress
        
        self.download_button.setEnabled(False)
        self.stop_button.setEnabled(True)
        self.progress_bar.setVisible(True)
        self.progress_bar.setRange(0, len(urls))
        self.log_output.clear()
        
        use_proxy = getattr(self, 'use_proxy', False)
        self.download_thread = DownloadThread(urls, tool_type, output_dir, self.selected_cookies, options, self.selected_site_key, use_proxy)
        self.download_thread.progress.connect(self.on_progress)
        self.download_thread.finished.connect(self.on_download_finished)
        self.download_thread.start()
    
    def on_progress(self, message):
        self.log_output.append(message)
        self.log_output.verticalScrollBar().setValue(self.log_output.verticalScrollBar().maximum())
    
    def on_download_finished(self, result):
        self.download_button.setEnabled(True)
        self.stop_button.setEnabled(False)
        self.progress_bar.setVisible(False)
        
        if result['success']:
            self.log_output.append("✓ 所有下载任务完成")
            QMessageBox.information(self, "成功", "所有下载任务完成")
        else:
            errors = [r['error'] for r in result['results'] if not r['success']]
            error_msg = ', '.join(filter(None, errors)) if errors else result.get('error', '')
            self.log_output.append(f"✗ 部分任务失败: {error_msg}")
            QMessageBox.warning(self, "警告", f"部分任务失败\n{error_msg}")
    
    def stop_download(self):
        if hasattr(self, 'download_thread') and self.download_thread.isRunning():
            self.download_thread.stop()
            self.log_output.append("正在取消下载...")


class ProxyTab(QWidget):
    def __init__(self):
        super().__init__()
        self.init_ui()
        self.load_proxy_config()
    
    def init_ui(self):
        layout = QVBoxLayout()
        
        form_layout = QVBoxLayout()
        
        row1 = QHBoxLayout()
        row1.addWidget(QLabel("代理类型:"))
        self.proxy_type_combobox = QComboBox()
        self.proxy_type_combobox.addItems(["http", "https", "socks4", "socks5"])
        row1.addWidget(self.proxy_type_combobox)
        
        row1.addWidget(QLabel("启用:"))
        self.enabled_checkbox = QCheckBox()
        row1.addWidget(self.enabled_checkbox)
        
        form_layout.addLayout(row1)
        
        row2 = QHBoxLayout()
        row2.addWidget(QLabel("主机:"))
        self.host_input = QLineEdit()
        self.host_input.setPlaceholderText("如: localhost")
        row2.addWidget(self.host_input)
        
        row2.addWidget(QLabel("端口:"))
        self.port_input = QLineEdit()
        self.port_input.setPlaceholderText("如: 8080")
        row2.addWidget(self.port_input)
        
        form_layout.addLayout(row2)
        
        row3 = QHBoxLayout()
        row3.addWidget(QLabel("用户名:"))
        self.username_input = QLineEdit()
        self.username_input.setPlaceholderText("可选")
        row3.addWidget(self.username_input)
        
        row3.addWidget(QLabel("密码:"))
        self.password_input = QLineEdit()
        self.password_input.setPlaceholderText("可选")
        self.password_input.setEchoMode(QLineEdit.EchoMode.Password)
        row3.addWidget(self.password_input)
        
        form_layout.addLayout(row3)
        
        button_layout = QHBoxLayout()
        self.save_button = QPushButton("保存")
        self.save_button.clicked.connect(self.save_proxy)
        button_layout.addWidget(self.save_button)
        
        self.reset_button = QPushButton("重置")
        self.reset_button.clicked.connect(self.load_proxy_config)
        button_layout.addWidget(self.reset_button)
        
        form_layout.addLayout(button_layout)
        
        layout.addLayout(form_layout)
        self.setLayout(layout)
    
    def load_proxy_config(self):
        config = get_current_proxy()
        if config:
            self.proxy_type_combobox.setCurrentText(config['proxy_type'])
            self.host_input.setText(config['host'])
            self.port_input.setText(str(config['port']))
            self.username_input.setText(config['username'] or '')
            self.password_input.setText(config['password'] or '')
            self.enabled_checkbox.setChecked(config['enabled'])
        else:
            self.host_input.clear()
            self.port_input.clear()
            self.username_input.clear()
            self.password_input.clear()
            self.enabled_checkbox.setChecked(False)
    
    def save_proxy(self):
        proxy_type = self.proxy_type_combobox.currentText()
        host = self.host_input.text().strip()
        port = self.port_input.text().strip()
        username = self.username_input.text().strip() or None
        password = self.password_input.text().strip() or None
        enabled = self.enabled_checkbox.isChecked()
        
        valid, message = validate_proxy_config(proxy_type, host, port)
        if not valid:
            QMessageBox.warning(self, "警告", message)
            return
        
        configure_proxy(proxy_type, host, int(port), username, password, enabled)
        QMessageBox.information(self, "成功", "代理配置保存成功")


class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        init_db()
        refresh_supported_sites()
        self.init_ui()
    
    def init_ui(self):
        self.setWindowTitle("Media Downloader")
        self.setGeometry(100, 100, 1000, 700)
        
        central_widget = QWidget()
        self.setCentralWidget(central_widget)
        
        layout = QVBoxLayout(central_widget)
        
        self.tab_widget = QTabWidget()
        
        self.login_tab = LoginTab()
        self.download_tab = DownloadTab()
        self.proxy_tab = ProxyTab()
        
        self.tab_widget.addTab(self.login_tab, "登录管理")
        self.tab_widget.addTab(self.download_tab, "下载")
        self.tab_widget.addTab(self.proxy_tab, "代理配置")
        
        layout.addWidget(self.tab_widget)


def main():
    app = QApplication(sys.argv)
    window = MainWindow()
    window.show()
    sys.exit(app.exec())


if __name__ == '__main__':
    main()