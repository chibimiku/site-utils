import sqlite3
import os

DB_NAME = "downloader.db"


def get_db_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), DB_NAME)


def init_db():
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()

    cursor.execute('''
        CREATE TABLE IF NOT EXISTS cookies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            site_key TEXT NOT NULL,
            site_name TEXT NOT NULL,
            cookies TEXT NOT NULL,
            use_proxy INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')
    
    try:
        cursor.execute('ALTER TABLE cookies ADD COLUMN use_proxy INTEGER DEFAULT 0')
    except sqlite3.OperationalError:
        pass

    cursor.execute('''
        CREATE TABLE IF NOT EXISTS supported_sites (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            site_key TEXT NOT NULL UNIQUE,
            site_name TEXT NOT NULL,
            tool_type TEXT NOT NULL,
            enabled INTEGER DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')

    cursor.execute('''
        CREATE TABLE IF NOT EXISTS proxy_config (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            proxy_type TEXT NOT NULL DEFAULT 'http',
            host TEXT NOT NULL,
            port INTEGER NOT NULL,
            username TEXT,
            password TEXT,
            enabled INTEGER DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    ''')

    cursor.execute('''
        CREATE TABLE IF NOT EXISTS download_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            url TEXT NOT NULL,
            tool_type TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            output_path TEXT,
            error_message TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            completed_at TIMESTAMP
        )
    ''')

    conn.commit()
    conn.close()


def add_cookies(site_key, site_name, cookies, use_proxy=False):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('''
        INSERT INTO cookies (site_key, site_name, cookies, use_proxy)
        VALUES (?, ?, ?, ?)
    ''', (site_key, site_name, cookies, 1 if use_proxy else 0))
    conn.commit()
    conn.close()


def get_all_cookies():
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('SELECT id, site_key, site_name, cookies, use_proxy, created_at FROM cookies ORDER BY created_at DESC')
    rows = cursor.fetchall()
    conn.close()
    return rows


def update_cookies(cookie_id, site_key, site_name, cookies, use_proxy=False):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('''
        UPDATE cookies SET site_key=?, site_name=?, cookies=?, use_proxy=?, updated_at=CURRENT_TIMESTAMP
        WHERE id=?
    ''', (site_key, site_name, cookies, 1 if use_proxy else 0, cookie_id))
    conn.commit()
    conn.close()


def delete_cookies(cookie_id):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('DELETE FROM cookies WHERE id=?', (cookie_id,))
    conn.commit()
    conn.close()


def get_cookies_by_site_key(site_key):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('SELECT cookies, site_name, use_proxy FROM cookies WHERE site_key=? ORDER BY created_at DESC LIMIT 1', (site_key,))
    row = cursor.fetchone()
    conn.close()
    if row:
        return (row[0], row[1], bool(row[2]))
    return (None, None, False)


def get_cookies_by_site_name(site_name):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('SELECT cookies, site_key FROM cookies WHERE site_name=? ORDER BY created_at DESC LIMIT 1', (site_name,))
    row = cursor.fetchone()
    conn.close()
    return (row[0], row[1]) if row else (None, None)


def get_configured_sites():
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('''
        SELECT DISTINCT c.site_key, c.site_name, s.tool_type 
        FROM cookies c 
        LEFT JOIN supported_sites s ON c.site_key = s.site_key 
        ORDER BY c.site_name
    ''')
    rows = cursor.fetchall()
    conn.close()
    return rows


def save_supported_sites(sites):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    for site_key, site_name, tool_type in sites:
        cursor.execute('''
            INSERT OR REPLACE INTO supported_sites (site_key, site_name, tool_type)
            VALUES (?, ?, ?)
        ''', (site_key, site_name, tool_type))
    conn.commit()
    conn.close()


def get_supported_sites(tool_type=None):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    if tool_type:
        cursor.execute('SELECT site_key, site_name, tool_type FROM supported_sites WHERE tool_type=? AND enabled=1 ORDER BY site_name', (tool_type,))
    else:
        cursor.execute('SELECT site_key, site_name, tool_type FROM supported_sites WHERE enabled=1 ORDER BY site_name')
    rows = cursor.fetchall()
    conn.close()
    return rows


def get_site_name_by_key(site_key):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('SELECT site_name FROM supported_sites WHERE site_key=?', (site_key,))
    row = cursor.fetchone()
    conn.close()
    return row[0] if row else site_key


def save_proxy_config(proxy_type, host, port, username=None, password=None, enabled=0):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('DELETE FROM proxy_config')
    cursor.execute('''
        INSERT INTO proxy_config (proxy_type, host, port, username, password, enabled)
        VALUES (?, ?, ?, ?, ?, ?)
    ''', (proxy_type, host, port, username, password, enabled))
    conn.commit()
    conn.close()


def get_proxy_config():
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('SELECT proxy_type, host, port, username, password, enabled FROM proxy_config LIMIT 1')
    row = cursor.fetchone()
    conn.close()
    if row:
        return {
            'proxy_type': row[0],
            'host': row[1],
            'port': row[2],
            'username': row[3],
            'password': row[4],
            'enabled': bool(row[5])
        }
    return None


def add_download_history(url, tool_type, status='pending', output_path=None, error_message=None):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('''
        INSERT INTO download_history (url, tool_type, status, output_path, error_message)
        VALUES (?, ?, ?, ?, ?)
    ''', (url, tool_type, status, output_path, error_message))
    conn.commit()
    conn.close()


def update_download_status(history_id, status, output_path=None, error_message=None):
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    if output_path and error_message:
        cursor.execute('''
            UPDATE download_history SET status=?, output_path=?, error_message=?, completed_at=CURRENT_TIMESTAMP
            WHERE id=?
        ''', (status, output_path, error_message, history_id))
    elif output_path:
        cursor.execute('''
            UPDATE download_history SET status=?, output_path=?, completed_at=CURRENT_TIMESTAMP
            WHERE id=?
        ''', (status, output_path, history_id))
    elif error_message:
        cursor.execute('''
            UPDATE download_history SET status=?, error_message=?, completed_at=CURRENT_TIMESTAMP
            WHERE id=?
        ''', (status, error_message, history_id))
    else:
        cursor.execute('''
            UPDATE download_history SET status=?, completed_at=CURRENT_TIMESTAMP
            WHERE id=?
        ''', (status, history_id))
    conn.commit()
    conn.close()


def get_download_history():
    conn = sqlite3.connect(get_db_path())
    cursor = conn.cursor()
    cursor.execute('SELECT id, url, tool_type, status, output_path, created_at, completed_at FROM download_history ORDER BY created_at DESC')
    rows = cursor.fetchall()
    conn.close()
    return rows


if __name__ == '__main__':
    init_db()
    print("Database initialized successfully.")