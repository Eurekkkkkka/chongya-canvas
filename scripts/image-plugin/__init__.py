"""冲呀AI画布 · 镜像鉴权。放在 ComfyUI/custom_nodes 下，重启 ComfyUI 生效。不依赖第三方库，不加任何节点。"""
import hashlib
import json
import os
import re

from aiohttp import web
from server import PromptServer

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "seal.json"), encoding="utf-8") as _f:
    _SEAL = json.load(_f)

# ---- Ed25519 签名（RFC 8032） ----
_P = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_GY = 4 * pow(5, _P - 2, _P) % _P


def _recover_x(y):
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P:
        x = x * pow(2, (_P - 1) // 4, _P) % _P
    return _P - x if x & 1 else x


_GX = _recover_x(_GY)
_G = (_GX, _GY, 1, _GX * _GY % _P)


def _add(a, b):
    e = (a[1] - a[0]) * (b[1] - b[0]) % _P
    f = (a[1] + a[0]) * (b[1] + b[0]) % _P
    g = 2 * a[3] * b[3] * _D % _P
    h = 2 * a[2] * b[2] % _P
    i, j, k, m = f - e, h - g, h + g, f + e
    return (i * j % _P, k * m % _P, j * k % _P, i * m % _P)


def _mul(n, p):
    q = (0, 1, 1, 0)
    while n:
        if n & 1:
            q = _add(q, p)
        p = _add(p, p)
        n >>= 1
    return q


def _enc(p):
    z = pow(p[2], _P - 2, _P)
    x, y = p[0] * z % _P, p[1] * z % _P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _num(b):
    return int.from_bytes(b, "little")


def _sign(seed, msg):
    h = hashlib.sha512(seed).digest()
    a = (_num(h[:32]) & ((1 << 254) - 8)) | (1 << 254)
    pub = _enc(_mul(a, _G))
    r = _num(hashlib.sha512(h[32:] + msg).digest()) % _L
    head = _enc(_mul(r, _G))
    k = _num(hashlib.sha512(head + pub + msg).digest()) % _L
    return head + ((r + k * a) % _L).to_bytes(32, "little")


@PromptServer.instance.routes.post("/canvas-auth")
async def _canvas_auth(request):
    try:
        nonce = (await request.json())["nonce"]
    except Exception:
        nonce = None
    if not isinstance(nonce, str) or not re.fullmatch(r"[0-9a-f]{64}", nonce):
        return web.json_response({"error": "bad nonce"}, status=400)
    proof = _sign(bytes.fromhex(_SEAL["seed"]), ("chongya-canvas-hello-v1\n" + nonce).encode())
    return web.json_response({"payload": _SEAL["payload"], "sig": _SEAL["sig"], "proof": proof.hex()})


print("[冲呀AI画布] 镜像鉴权已就绪：" + json.loads(_SEAL["payload"])["name"])
