"""扫描并清理损坏/不完整的视频文件

通过 webm EBML 头部解析获取实际时长，与文件大小交叉验证：
- 文件 < 1MB：几乎确定损坏
- webm 无法解析时长：可能损坏
- 时长/大小比异常：可能不完整

用法：
    python 清理损坏视频.py            # 扫描报告
    python 清理损坏视频.py --clean    # 扫描并删除损坏文件
"""

import os, sys, struct
from pathlib import Path

VIDEOS_DIR = Path(__file__).parent / "data" / "twitter_collector" / "videos"


def parse_webm_duration(filepath: Path) -> tuple[float | None, bool]:
    """解析 webm EBML 结构，提取 Segment Info > Duration (0x4489)。
    返回 (duration_seconds, is_reliable) — is_reliable 表示解析出的值是否可信。
    """
    try:
        with open(filepath, "rb") as f:
            data = f.read()

        if len(data) < 100 or data[:4] != b"\x1a\x45\xdf\xa3":
            return None, False

        # 搜索 Duration element: 0x4489
        idx = data.find(b"\x44\x89")
        if idx == -1:
            return None, False

        # Duration element: [44 89] [size] [float64]
        pos = idx + 2
        # EBML variable-length integer for size (typically 0x88 = 8 bytes)
        first = data[pos]
        if first & 0x80:
            size = first & 0x7F
        else:
            size = first
        pos += 1

        # Sanity check: Duration should be 8 bytes (float64)
        if pos + 8 > len(data):
            return None, False

        # 读 float64 (big-endian)
        raw = data[pos:pos + 8]
        duration = struct.unpack(">d", raw)[0]

        # 正常视频时长在 0.1 ~ 36000 秒 (10 小时)
        if 0 < duration < 36000:
            return duration, True
        elif duration == 0:
            return 0, True  # 0 秒是有效的（但可能不完整）
        else:
            # 垃圾值（负数、inf、超大值）— 0x4489 匹配到了视频数据而非元数据
            return None, False
    except Exception:
        return None, False


def scan_videos() -> list[dict]:
    """扫描视频目录，返回所有文件的诊断结果"""
    results = []
    if not VIDEOS_DIR.exists():
        print(f"目录不存在: {VIDEOS_DIR}")
        return results

    for f in sorted(VIDEOS_DIR.iterdir()):
        if not f.is_file():
            continue
        size_mb = f.stat().st_size / (1024 * 1024)
        duration, reliable = parse_webm_duration(f)

        damaged = False
        reason = ""

        if size_mb < 0.5:
            damaged = True
            reason = "文件过小 (<0.5MB)，录制不完整"
        elif size_mb < 1.0 and (duration is None or not reliable):
            damaged = True
            reason = "文件 <1MB 且无法解析有效时长"
        elif duration is None:
            damaged = True
            reason = "webm 头有效但缺少 Duration 元数据，录制可能未完成"
        elif duration == 0:
            damaged = True
            reason = "Duration 为 0，录制在元数据写入前中断"
        elif not reliable:
            damaged = True
            reason = "Duration 值为垃圾数据，录制不完整"

        results.append({
            "name": f.name,
            "size_mb": size_mb,
            "duration": duration,
            "reliable": reliable,
            "damaged": damaged,
            "reason": reason,
        })

    return results


def main():
    clean_mode = "--clean" in sys.argv

    results = scan_videos()
    if not results:
        print("视频目录为空或不存在")
        return

    damaged = [r for r in results if r["damaged"]]
    healthy = [r for r in results if not r["damaged"]]

    print(f"\n{'='*60}")
    print(f"视频目录: {VIDEOS_DIR}")
    print(f"总计: {len(results)} 个文件")
    print(f"损坏/不完整: {len(damaged)} 个")
    print(f"正常: {len(healthy)} 个")

    if damaged:
        print(f"\n--- 损坏/不完整文件 ---")
        for r in damaged:
            dur_str = f"{r['duration']:.0f}s" if r["duration"] else "Unknown"
            print(f"  ✗ {r['name']}")
            print(f"    大小: {r['size_mb']:.2f}MB, 时长: {dur_str}, 原因: {r['reason']}")

    if healthy:
        print(f"\n--- 正常文件 ---")
        for r in healthy:
            dur_str = f"{r['duration']:.0f}s" if r["duration"] else "N/A"
            print(f"  ✓ {r['name']}  [{r['size_mb']:.2f}MB, {dur_str}]")

    if clean_mode and damaged:
        print(f"\n--- 清理模式：删除 {len(damaged)} 个损坏文件 ---")
        for r in damaged:
            filepath = VIDEOS_DIR / r["name"]
            try:
                filepath.unlink()
                print(f"  已删除: {r['name']}")
            except Exception as e:
                print(f"  删除失败: {r['name']} - {e}")
        print(f"\n清理完成。下次采集时将重新下载这些视频。")
    elif not clean_mode and damaged:
        print(f"\n提示: 运行 'python 清理损坏视频.py --clean' 来删除这些损坏文件")

    print(f"{'='*60}\n")


if __name__ == "__main__":
    main()
