import sys
import os
import argparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from database import init_db
from site_manager import get_all_supported_sites, refresh_supported_sites
from cookies_manager import get_cookies_list
from downloader import batch_download


def list_sites():
    init_db()
    sites = get_all_supported_sites()
    print(f"共支持 {len(sites)} 个站点:")
    print("-" * 80)
    for site_key, site_name, tool_type in sites:
        print(f"{site_key:20s} - {site_name:30s} ({tool_type})")


def list_cookies():
    init_db()
    cookies = get_cookies_list()
    print(f"共保存 {len(cookies)} 条cookies记录:")
    print("-" * 80)
    for row in cookies:
        print(f"ID:{row[0]:3d}  SiteKey:{row[1]:20s}  SiteName:{row[2]:30s}  Created:{row[4]}")


def cli_download(args):
    init_db()
    
    urls = args.urls.split(',') if args.urls else []
    if not urls:
        print("错误: 请提供URL")
        return
    
    output_dir = args.output_dir if args.output_dir else os.path.expanduser("~/Downloads")
    tool_type = args.tool if args.tool else "gallery-dl"
    
    def print_progress(msg):
        print(f"[进度] {msg}")
    
    try:
        print(f"开始下载，工具: {tool_type}, 输出目录: {output_dir}")
        print(f"URLs: {', '.join(urls)}")
        
        extra_args = {}
        if args.range:
            extra_args['range'] = args.range
            print(f"下载范围: {args.range}")
        
        if args.overwrite:
            extra_args['skip_existing'] = False
            print("模式: 覆盖已下载文件")
        elif args.skip_existing:
            extra_args['skip_existing'] = True
            print("模式: 跳过已下载文件")
        
        result = batch_download(
            urls,
            tool_type,
            output_dir=output_dir,
            progress_callback=print_progress,
            site_key=args.site_key if args.site_key else None,
            **extra_args
        )
        
        if isinstance(result, dict) and 'results' in result:
            results = result['results']
        else:
            results = result if isinstance(result, list) else []
        
        success_count = sum(1 for r in results if r.get('success', False))
        print(f"\n下载完成: {success_count}/{len(results)} 成功")
        
        for r in results:
            status = "✓" if r.get('success', False) else "✗"
            print(f"  {status} {r.get('url', '')}")
            if not r.get('success', False) and r.get('error'):
                print(f"    错误: {r['error']}")
                
    except Exception as e:
        print(f"下载失败: {str(e)}")


def test_mode():
    init_db()
    print("测试模式启动...")
    
    try:
        print("1. 测试数据库连接...")
        sites = get_all_supported_sites()
        print(f"   ✓ 数据库正常，已缓存 {len(sites)} 个站点")
        
        print("2. 测试站点刷新...")
        count = refresh_supported_sites()
        print(f"   ✓ 站点刷新成功，共 {count} 个站点")
        
        print("3. 测试cookies列表...")
        cookies = get_cookies_list()
        print(f"   ✓ Cookies列表获取成功，共 {len(cookies)} 条记录")
        
        print("\n所有测试通过！")
    except Exception as e:
        print(f"测试失败: {str(e)}")
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description="Media Downloader")
    parser.add_argument("--cli", "-c", action="store_true", help="命令行模式")
    parser.add_argument("--list-sites", action="store_true", help="列出所有支持的站点")
    parser.add_argument("--list-cookies", action="store_true", help="列出已保存的cookies")
    parser.add_argument("--test", action="store_true", help="测试模式，快速验证功能")
    parser.add_argument("--download", action="store_true", help="命令行下载模式")
    parser.add_argument("--urls", type=str, help="要下载的URL，逗号分隔")
    parser.add_argument("--tool", type=str, choices=["gallery-dl", "yt-dlp"], default="gallery-dl", help="下载工具")
    parser.add_argument("--output-dir", "-o", type=str, help="输出目录")
    parser.add_argument("--site-key", "-s", type=str, help="站点key（用于选择cookies）")
    parser.add_argument("--range", type=str, help="下载范围，如: 1-30")
    parser.add_argument("--skip-existing", action="store_true", default=True, help="跳过已下载文件（默认开启）")
    parser.add_argument("--overwrite", action="store_true", help="覆盖已下载文件（与--skip-existing互斥）")
    
    args = parser.parse_args()
    
    if args.cli or args.list_sites or args.list_cookies or args.test or args.download:
        if args.list_sites:
            list_sites()
        elif args.list_cookies:
            list_cookies()
        elif args.test:
            test_mode()
        elif args.download:
            cli_download(args)
        else:
            print("命令行模式")
            print("可用命令:")
            print("  --list-sites   列出所有支持的站点")
            print("  --list-cookies 列出已保存的cookies")
            print("  --test         测试模式")
            print("  --download     命令行下载")
    else:
        from main_window import main as gui_main
        gui_main()


if __name__ == '__main__':
    main()
