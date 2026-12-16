"""Windows notification area launcher for the X archive."""

import argparse
import logging
import os
import subprocess
import sys
import threading
import webbrowser
import winreg
from pathlib import Path

from x_archive_server import DEFAULT_FOLDER, start_server


RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "SiteUtilsXArchive"
SCRIPT = Path(__file__).resolve()
TRAY_DEPS = SCRIPT.parent / "data" / "x-tray-deps"


def startup_command():
    pythonw = Path(sys.executable).with_name("pythonw.exe")
    if not pythonw.is_file():
        raise FileNotFoundError(pythonw)
    return subprocess.list2cmdline([str(pythonw), "-B", str(SCRIPT)])


def startup_enabled():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            return winreg.QueryValueEx(key, RUN_NAME)[0] == startup_command()
    except FileNotFoundError:
        return False


def set_startup(enabled):
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
        if enabled:
            winreg.SetValueEx(key, RUN_NAME, 0, winreg.REG_SZ, startup_command())
        elif startup_enabled():
            winreg.DeleteValue(key, RUN_NAME)


def run_tray():
    sys.path.insert(0, str(TRAY_DEPS))
    import pystray
    from PIL import Image, ImageDraw

    server = start_server()
    if server is None:
        logging.info("端口 8765 已占用，跳过重复启动")
        return

    def open_report():
        webbrowser.open("http://127.0.0.1:8765/")

    def toggle_startup(icon, item):
        set_startup(not startup_enabled())

    def toggle_pause(icon, item):
        collector = server.archive.collector
        collector.pause(not collector.info()["paused"])

    image = Image.new("RGBA", (64, 64))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((2, 2, 61, 61), radius=14, fill="#07559d")
    draw.line([(17, 15), (47, 47)], fill="white", width=7)
    draw.line([(47, 15), (17, 47)], fill="white", width=7)
    item = pystray.MenuItem
    menu = pystray.Menu(
        item("打开本地汇总", open_report, default=True),
        item("打开归档目录", lambda: os.startfile(str(server.archive.folder))),
        item("暂停自动采集", toggle_pause, checked=lambda _: server.archive.collector.info()["paused"]),
        item("登录时自动启动", toggle_startup, checked=lambda _: startup_enabled()),
        pystray.Menu.SEPARATOR,
        item("退出归档服务", lambda icon: icon.stop()),
    )
    icon = pystray.Icon("SiteUtilsXArchive", image, "X 时间线归档", menu)
    server.refresh_tray = icon.update_menu

    def ready(icon):
        icon.visible = True
        logging.info("托盘已就绪，PID %s，登录自启 %s", os.getpid(), startup_enabled())

    with server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            icon.run(setup=ready)
        finally:
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--enable-startup", action="store_true")
    group.add_argument("--disable-startup", action="store_true")
    args = parser.parse_args()
    DEFAULT_FOLDER.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(filename=DEFAULT_FOLDER / "tray.log", encoding="utf-8",
                        format="%(asctime)s %(levelname)s %(message)s", level=logging.INFO)
    try:
        if args.disable_startup:
            set_startup(False)
        else:
            if args.enable_startup:
                set_startup(True)
            if sys.stderr is None:
                sys.stderr = (DEFAULT_FOLDER / "server.stderr.log").open("a", encoding="utf-8")
            run_tray()
    except Exception:
        logging.exception("托盘启动失败")
        raise
