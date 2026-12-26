# -*- coding: utf-8 -*-
"""
米哈游风控辅助（取自 genshin_characters.py，规避 retcode=10034 等）。

device_id / device_fp 一次生成后缓存到本地文件，保证跨请求、跨重启一致。
"""

import json
import os
import time
import uuid

import requests

# ===== 接口地址（与 src/adapters/apiUrls.ts 一致） =====
ACT_MIHOYO_BASE_URL = "https://act.mihoyo.com/"
DEVICE_FP_URL = "https://public-data-api.mihoyo.com/device-fp/api/getFp"

FP_CACHE_FILE = ".gi_device_fp.json"

TIMEOUT = 10


def _cache_path():
    cwd = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(cwd, FP_CACHE_FILE)


def _read_cache() -> dict:
    try:
        with open(_cache_path(), "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _write_cache(data: dict):
    with open(_cache_path(), "w", encoding="utf-8") as f:
        json.dump(data, f)


def get_device_id() -> str:
    """device_id 一次生成后固定（对标 localStorage 的 mysDeviceId）"""
    cached = _read_cache()
    device_id = cached.get("device_id", "")
    if device_id:
        return device_id
    device_id = str(uuid.uuid4())
    _write_cache({**cached, "device_id": device_id})
    return device_id


def get_fp(device_id: str) -> str:
    """申请设备指纹并缓存到本地文件（对标 common.ts getFp）"""
    cached = _read_cache()
    if cached.get("device_id") == device_id and cached.get("fp"):
        return cached["fp"]

    payload = {
        "seed_id": str(uuid.uuid4()),
        "device_id": device_id.upper(),
        "platform": "1",
        "seed_time": str(int(time.time() * 1000)),
        "ext_fields": json.dumps({
            "proxyStatus": "0",
            "accelerometer": "-0.159515x-0.830887x-0.682495",
            "ramCapacity": "3746",
            "IDFV": device_id.upper(),
            "gyroscope": "-0.191951x-0.112927x0.632637",
            "isJailBreak": "0",
            "model": "iPhone12,5",
            "ramRemain": "115",
            "chargeStatus": "1",
            "networkType": "WIFI",
            "vendor": "--",
            "osVersion": "17.0.2",
            "batteryStatus": "50",
            "screenSize": "414x896",
            "cpuCores": "6",
            "appMemory": "55",
            "romCapacity": "488153",
            "romRemain": "157348",
            "cpuType": "CPU_TYPE_ARM64",
            "magnetometer": "-84.426331x-89.708435x-37.117889",
        }, separators=(",", ":")),
        "app_name": "bbs_cn",
        "device_fp": "38d7ee834d1e9",
    }
    headers = {
        "Referer": ACT_MIHOYO_BASE_URL,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36",
        "Content-Type": "application/json",
    }
    r = requests.post(DEVICE_FP_URL, json=payload, headers=headers, timeout=TIMEOUT)
    data = r.json()
    if data.get("retcode") != 0:
        print(f"[警告] device-fp 获取失败 retcode={data.get('retcode')}: {data.get('message')}")
        return ""
    fp = data["data"]["device_fp"]
    _write_cache({**cached, "device_id": device_id, "fp": fp})
    return fp


def build_genshin_headers(cookie: str, fp: str, device_id: str) -> dict:
    """带设备指纹的完整请求头（对标 hoyo.ts buildGenshinHeaders）"""
    return {
        "Referer": ACT_MIHOYO_BASE_URL,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                      "(KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36",
        "Content-Type": "application/json",
        "Cookie": cookie,
        "x-rpc-device_fp": fp,
        "x-rpc-device_id": device_id,
        "x-rpc-platform": "4",
        "x-rpc-lrsag": "",
        "x-rpc-page": "__#",
    }
