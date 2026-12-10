from database import save_supported_sites, get_supported_sites, get_site_name_by_key


SITE_DISPLAY_NAMES = {
    'pixiv': 'Pixiv',
    'twitter': 'Twitter/X',
    'instagram': 'Instagram',
    'reddit': 'Reddit',
    'tumblr': 'Tumblr',
    'deviantart': 'DeviantArt',
    'bilibili': 'Bilibili',
    'youtube': 'YouTube',
    'vimeo': 'Vimeo',
    'tiktok': 'TikTok',
    'soundcloud': 'SoundCloud',
    'facebook': 'Facebook',
    'fanbox': 'Fanbox',
    'patreon': 'Patreon',
    'kemono': 'Kemono',
    'fantia': 'Fantia',
    'mastodon': 'Mastodon',
    'misskey': 'Misskey',
    'bluesky': 'Bluesky',
    'flickr': 'Flickr',
    'imgur': 'Imgur',
    'pinterest': 'Pinterest',
    'artstation': 'ArtStation',
    'nhentai': 'nHentai',
    'mangadex': 'MangaDex',
    'hitomi': 'Hitomi',
    'sankaku': 'Sankaku',
    'danbooru': 'Danbooru',
    'gelbooru': 'Gelbooru',
    'e621': 'e621',
    'exhentai': 'ExHentai',
    'hentaifoundry': 'Hentai Foundry',
    'furaffinity': 'Fur Affinity',
    'inkbunny': 'Inkbunny',
    'twitch': 'Twitch',
    'discord': 'Discord',
    'boosty': 'Boosty',
    'subscribestar': 'SubscribeStar',
    'skeb': 'Skeb',
    'booth': 'Booth',
    'itchio': 'itch.io',
    'koofr': 'Koofr',
    'gofile': 'GoFile',
    'catbox': 'Catbox',
    'cyberdrop': 'CyberDrop',
    'imgchest': 'ImageChest',
    'imgpile': 'ImgPile',
    'pixeldrain': 'PixelDrain',
    'wallhaven': 'Wallhaven',
    'unsplash': 'Unsplash',
    '500px': '500px',
    'picarto': 'Picarto',
    'piczel': 'Pixzel',
    'pillowfort': 'Pillowfort',
    'substack': 'Substack',
    'substack': 'Substack',
    'substack': 'Substack',
}


def get_gallery_dl_sites():
    try:
        import gallery_dl.extractor as gdl_extractor
        sites = []
        for module_name in gdl_extractor.modules:
            if module_name in ('common', 'oauth', 'recursive', 'utils', 'message', 'noop', 'generic', 'directlink', 'urlshortener', 'urlgalleries', 'imagehosts', 'mixdrop', 'tungsten', 'turbo', 'ytdl'):
                continue
            display_name = SITE_DISPLAY_NAMES.get(module_name, module_name.capitalize())
            sites.append((module_name, display_name, 'gallery-dl'))
        return sites
    except ImportError:
        return []


def get_yt_dlp_sites():
    try:
        import yt_dlp
        sites = []
        extractor_list = yt_dlp.list_extractors()
        seen = set()
        for ext in extractor_list:
            ie_key = getattr(ext, 'IE_KEY', None)
            if not ie_key or ie_key in seen:
                continue
            seen.add(ie_key)
            if ie_key in ('Generic', 'CommonMistakes', 'YoutubeDL'):
                continue
            display_name = SITE_DISPLAY_NAMES.get(ie_key.lower(), ie_key)
            sites.append((ie_key.lower(), display_name, 'yt-dlp'))
        return sites
    except ImportError:
        return []


def refresh_supported_sites():
    gdl_sites = get_gallery_dl_sites()
    ytdlp_sites = get_yt_dlp_sites()
    all_sites = gdl_sites + ytdlp_sites
    save_supported_sites(all_sites)
    return len(all_sites)


def get_all_supported_sites():
    return get_supported_sites()


def get_sites_by_tool(tool_type):
    return get_supported_sites(tool_type)


def get_display_name(site_key):
    return get_site_name_by_key(site_key)


def find_matching_site(url):
    try:
        import gallery_dl.extractor as gdl_extractor
        extr = gdl_extractor.find(url)
        if extr:
            category = getattr(extr, 'category', None)
            if category:
                return (category, 'gallery-dl')
    except ImportError:
        pass

    try:
        import yt_dlp
        with yt_dlp.YoutubeDL({'quiet': True}) as ydl:
            info = ydl.extract_info(url, download=False)
            if info:
                ie_key = info.get('extractor_key')
                if ie_key:
                    return (ie_key.lower(), 'yt-dlp')
    except Exception:
        pass

    return (None, None)


if __name__ == '__main__':
    count = refresh_supported_sites()
    print(f"Refreshed {count} supported sites")
    sites = get_all_supported_sites()
    print(f"Total sites in DB: {len(sites)}")
    print("First 20 sites:")
    for site in sites[:20]:
        print(f"  {site[0]} - {site[1]} ({site[2]})")