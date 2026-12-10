import os
import sys
import json
import tempfile
import shutil
from database import get_proxy_config, add_download_history, update_download_status
from cookies_manager import get_site_cookies_by_key, get_site_cookies_by_name
from site_manager import find_matching_site


class GalleryDLDownloader:
    def __init__(self):
        self.proxy_config = get_proxy_config()
        self._interrupted = False
    
    def build_proxy_url(self):
        if not self.proxy_config or not self.proxy_config['enabled']:
            return None
        proxy = self.proxy_config
        proxy_type = proxy['proxy_type']
        host = proxy['host']
        port = proxy['port']
        username = proxy.get('username')
        password = proxy.get('password')
        
        if username and password:
            return f"{proxy_type}://{username}:{password}@{host}:{port}"
        return f"{proxy_type}://{host}:{port}"
    
    def set_interrupted(self):
        self._interrupted = True
    
    def download(self, url, output_dir='.', cookies=None, use_proxy=True, **kwargs):
        try:
            import gallery_dl
            from gallery_dl import config, job, extractor
            
            config.load()
            
            proxy_url = self.build_proxy_url()
            if use_proxy and proxy_url:
                config.set(("downloader",), "proxy", proxy_url)
            
            config.set(("extractor",), "base-directory", output_dir)
            
            extr = extractor.find(url)
            if not extr:
                return {'success': False, 'error': f"Unsupported URL: {url}"}
            
            if cookies:
                if isinstance(cookies, dict):
                    cookie_str = '; '.join([f'{k}={v}' for k, v in cookies.items()])
                else:
                    cookie_str = str(cookies)
                
                category = getattr(extr, 'category', 'default')
                config.set(("extractor", category), "cookies", cookie_str)
            
            for key, value in kwargs.items():
                if key == 'format':
                    config.set(("extractor",), "format", value)
                elif key == 'sleep':
                    config.set(("extractor",), "sleep", value)
                elif key == 'range':
                    config.set(("extractor",), "post-range", value)
                elif key == 'skip_existing':
                    config.set(("downloader",), "skip", "yes" if value else "no")
            
            dl_job = job.DownloadJob(extr)
            result = dl_job.run()
            
            return {'success': True, 'result': result, 'output_dir': output_dir}
        
        except ImportError:
            return {'success': False, 'error': "gallery-dl not installed. Please run: pip install gallery-dl"}
        except Exception as e:
            return {'success': False, 'error': str(e)}


class YTDLPDownloader:
    def __init__(self):
        self.proxy_config = get_proxy_config()
        self._interrupted = False
    
    def build_proxy_url(self):
        if not self.proxy_config or not self.proxy_config['enabled']:
            return None
        proxy = self.proxy_config
        proxy_type = proxy['proxy_type']
        host = proxy['host']
        port = proxy['port']
        username = proxy.get('username')
        password = proxy.get('password')
        
        if username and password:
            return f"{proxy_type}://{username}:{password}@{host}:{port}"
        return f"{proxy_type}://{host}:{port}"
    
    def set_interrupted(self):
        self._interrupted = True
    
    @staticmethod
    def _write_cookie_file(cookies):
        if isinstance(cookies, dict):
            cookie_items = cookies.items()
        else:
            cookie_str = str(cookies)
            cookie_items = []
            for part in cookie_str.split(';'):
                part = part.strip()
                if '=' in part:
                    key, value = part.split('=', 1)
                    cookie_items.append((key.strip(), value.strip()))
        
        fd, path = tempfile.mkstemp(suffix='.txt', prefix='cookies_')
        try:
            with os.fdopen(fd, 'w') as f:
                f.write("# Netscape HTTP Cookie File\n")
                for name, value in cookie_items:
                    f.write(f"\tFALSE\t/\tFALSE\t0\t{name}\t{value}\n")
            return path
        except Exception:
            os.close(fd)
            os.unlink(path)
            raise
    
    @staticmethod
    def _wrap_progress_callback(callback):
        def wrapper(d):
            status = d.get('status', '')
            filename = d.get('filename', '')
            downloaded_bytes = d.get('downloaded_bytes', 0)
            total_bytes = d.get('total_bytes', 0)
            
            if status == 'downloading':
                if total_bytes > 0:
                    percent = (downloaded_bytes / total_bytes) * 100
                    message = f"下载中: {filename} ({percent:.1f}%)"
                else:
                    message = f"下载中: {filename} ({downloaded_bytes} bytes)"
            elif status == 'finished':
                message = f"完成: {filename}"
            elif status == 'error':
                message = f"错误: {filename}"
            else:
                message = f"{status}: {filename}"
            
            if callback:
                callback(message)
        
        return wrapper
    
    def download(self, url, output_dir='.', cookies=None, use_proxy=True, **kwargs):
        cookie_file = None
        try:
            import yt_dlp
            
            ydl_opts = {
                'outtmpl': os.path.join(output_dir, '%(title)s-%(id)s.%(ext)s'),
            }
            
            proxy_url = self.build_proxy_url()
            if use_proxy and proxy_url:
                ydl_opts['proxy'] = proxy_url
            
            if cookies:
                cookie_file = self._write_cookie_file(cookies)
                ydl_opts['cookiefile'] = cookie_file
            
            for key, value in kwargs.items():
                if key == 'format':
                    ydl_opts['format'] = value
                elif key == 'merge_output_format':
                    ydl_opts['merge_output_format'] = value
                elif key == 'postprocessors':
                    ydl_opts['postprocessors'] = value
                elif key == 'quiet':
                    ydl_opts['quiet'] = value
                elif key == 'range':
                    if '-' in value:
                        start, end = value.split('-', 1)
                        ydl_opts['playliststart'] = int(start.strip())
                        ydl_opts['playlistend'] = int(end.strip())
                    else:
                        ydl_opts['playlistend'] = int(value.strip())
                elif key == 'skip_existing':
                    ydl_opts['overwrites'] = not value
            
            progress_callback = kwargs.get('progress_callback')
            if progress_callback:
                ydl_opts['progress_hooks'] = [self._wrap_progress_callback(progress_callback)]
            
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                ydl.download([url])
            
            return {'success': True, 'output_dir': output_dir}
        
        except ImportError:
            return {'success': False, 'error': "yt-dlp not installed. Please run: pip install yt-dlp"}
        except Exception as e:
            return {'success': False, 'error': str(e)}
        finally:
            if cookie_file and os.path.exists(cookie_file):
                os.unlink(cookie_file)


def batch_download(urls, tool_type, output_dir='.', cookies=None, site_key=None, **kwargs):
    results = []
    
    if tool_type == 'gallery-dl':
        downloader = GalleryDLDownloader()
    elif tool_type == 'yt-dlp':
        downloader = YTDLPDownloader()
    else:
        return {'success': False, 'error': f"Unknown tool type: {tool_type}"}
    
    progress_callback = kwargs.get('progress_callback')
    use_proxy = kwargs.get('use_proxy', True)
    
    for url in urls:
        url = url.strip()
        if not url:
            continue
        
        history_id = add_download_history(url, tool_type)
        
        if progress_callback:
            progress_callback(f"正在处理: {url}")
        
        url_cookies = cookies
        url_use_proxy = use_proxy
        
        if not url_cookies:
            if site_key:
                url_cookies, _, url_use_proxy = get_site_cookies_by_key(site_key)
            else:
                matched_site_key, matched_tool = find_matching_site(url)
                if matched_site_key:
                    url_cookies, _, url_use_proxy = get_site_cookies_by_key(matched_site_key)
        
        result = downloader.download(url, output_dir=output_dir, cookies=url_cookies, use_proxy=url_use_proxy, **kwargs)
        
        if result['success']:
            update_download_status(history_id, 'completed', output_path=output_dir)
            if progress_callback:
                progress_callback(f"完成: {url}")
        else:
            update_download_status(history_id, 'failed', error_message=result.get('error'))
            if progress_callback:
                progress_callback(f"失败: {url} - {result.get('error', '')}")
        
        results.append({
            'url': url,
            'success': result['success'],
            'error': result.get('error'),
            'output_dir': result.get('output_dir')
        })
    
    return {'success': all(r['success'] for r in results), 'results': results}


if __name__ == '__main__':
    if len(sys.argv) < 3:
        print("Usage: python downloader.py <tool_type> <url> [output_dir]")
        print("tool_type: gallery-dl or yt-dlp")
        sys.exit(1)
    
    tool_type = sys.argv[1]
    url = sys.argv[2]
    output_dir = sys.argv[3] if len(sys.argv) > 3 else '.'
    
    if tool_type == 'gallery-dl':
        downloader = GalleryDLDownloader()
    elif tool_type == 'yt-dlp':
        downloader = YTDLPDownloader()
    else:
        print(f"Unknown tool type: {tool_type}")
        sys.exit(1)
    
    result = downloader.download(url, output_dir=output_dir)
    print(json.dumps(result, indent=2))