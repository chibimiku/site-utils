from database import save_proxy_config, get_proxy_config


def configure_proxy(proxy_type, host, port, username=None, password=None, enabled=False):
    save_proxy_config(proxy_type, host, port, username, password, 1 if enabled else 0)


def get_current_proxy():
    return get_proxy_config()


def is_proxy_enabled():
    config = get_proxy_config()
    return config and config.get('enabled', False)


def build_proxy_url():
    config = get_proxy_config()
    if not config or not config['enabled']:
        return None
    
    proxy_type = config['proxy_type']
    host = config['host']
    port = config['port']
    username = config.get('username')
    password = config.get('password')
    
    if username and password:
        return f"{proxy_type}://{username}:{password}@{host}:{port}"
    return f"{proxy_type}://{host}:{port}"


def validate_proxy_config(proxy_type, host, port):
    if not proxy_type or proxy_type not in ['http', 'https', 'socks4', 'socks5']:
        return False, "Invalid proxy type. Must be http, https, socks4, or socks5"
    
    if not host:
        return False, "Proxy host is required"
    
    try:
        port = int(port)
        if port < 1 or port > 65535:
            return False, "Invalid port number. Must be between 1 and 65535"
    except ValueError:
        return False, "Port must be a number"
    
    return True, "Valid"


if __name__ == '__main__':
    configure_proxy('http', 'localhost', 8080, enabled=True)
    config = get_current_proxy()
    print("Proxy config:", config)
    print("Proxy URL:", build_proxy_url())