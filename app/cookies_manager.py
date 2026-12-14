import json
import re
from database import add_cookies, get_all_cookies, update_cookies, delete_cookies, get_cookies_by_site_key, get_cookies_by_site_name


def parse_cookie_string(cookie_string):
    cookies = {}
    for part in cookie_string.split(';'):
        part = part.strip()
        if '=' in part:
            key, value = part.split('=', 1)
            cookies[key.strip()] = value.strip()
    return cookies


def parse_cookie_json(cookie_json):
    try:
        data = json.loads(cookie_json)
        if isinstance(data, list):
            cookies = {}
            for item in data:
                if 'name' in item and 'value' in item:
                    cookies[item['name']] = item['value']
            return cookies
        elif isinstance(data, dict):
            return data
    except json.JSONDecodeError:
        pass
    return None


def import_cookies_from_string(cookie_input):
    cookies = parse_cookie_string(cookie_input)
    if cookies:
        return cookies
    
    cookies = parse_cookie_json(cookie_input)
    if cookies:
        return cookies
    
    return None


def format_cookies_to_string(cookies):
    return '; '.join([f'{k}={v}' for k, v in cookies.items()])


def save_cookies(site_key, site_name, cookies, use_proxy=False):
    if isinstance(cookies, dict):
        cookie_str = format_cookies_to_string(cookies)
    else:
        cookie_str = str(cookies)
    add_cookies(site_key, site_name, cookie_str, use_proxy)


def get_cookies_list():
    return get_all_cookies()


def modify_cookies(cookie_id, site_key, site_name, cookies, use_proxy=False):
    if isinstance(cookies, dict):
        cookie_str = format_cookies_to_string(cookies)
    else:
        cookie_str = str(cookies)
    update_cookies(cookie_id, site_key, site_name, cookie_str, use_proxy)


def remove_cookies(cookie_id):
    delete_cookies(cookie_id)


def get_site_cookies_by_key(site_key):
    cookie_str, site_name, use_proxy = get_cookies_by_site_key(site_key)
    if cookie_str:
        return parse_cookie_string(cookie_str), site_name, use_proxy
    return None, None, False


def get_site_cookies_by_name(site_name):
    cookie_str, site_key = get_cookies_by_site_name(site_name)
    if cookie_str:
        return parse_cookie_string(cookie_str), site_key
    return None, None


def extract_site_name_from_url(url):
    pattern = r'https?://(?:www\.)?([^/]+)'
    match = re.match(pattern, url)
    if match:
        return match.group(1)
    return url


if __name__ == '__main__':
    test_cookies = 'session_id=abc123; user_token=xyz789'
    parsed = parse_cookie_string(test_cookies)
    print("Parsed cookies:", parsed)
    
    formatted = format_cookies_to_string(parsed)
    print("Formatted cookies:", formatted)