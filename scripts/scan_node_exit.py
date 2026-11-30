#!/usr/bin/env python3
"""批量查询 Loon 节点真实出口 IP / 国家，筛出"真美国"节点。

原理：读取 Loon 已缓存的节点列表（~/Library/Application Support/com.loon.Loon/remoteProxy），
转成 mihomo 配置，通过 mihomo 的 REST API 逐个切换节点，再经该节点请求 ipinfo.io，
记录出口国家。最后输出 TSV 报告和一份可直接粘贴到 Loon [Remote Filter] 的 NameRegex。

重要：必须在 **Loon 关闭**（或不在 Loon TUN 接管下）的网络中运行。
Loon 开启时会接管 DNS（实测所有域名被解析到 198.0.9.x）和全部 TCP，导致节点域名解析失败、
且出口节点可能封掉节点自身的高位端口，扫描结果不可信。

用法：
  python3 scripts/scan_node_exit.py                 # 扫全部节点
  python3 scripts/scan_node_exit.py --filter 美国    # 只扫名字含"美国"的节点
  python3 scripts/scan_node_exit.py --out report.tsv

依赖：curl、python3；首次运行会自动下载 mihomo（~20MB，macOS arm64）。
"""
import argparse
import glob
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.join(HERE, '.scan')
MIHOMO = os.path.join(WORK, 'mihomo')
CONF = os.path.join(WORK, 'config.json')
MIHOMO_URL = ('https://github.com/MetaCubeX/mihomo/releases/download/v1.19.34/'
              'mihomo-darwin-arm64-v1.19.34.gz')
API = 'http://127.0.0.1:19090'
PROXY = 'http://127.0.0.1:7899'
SKIP = re.compile(r'剩余流量|套餐到期|距离下次重置|官网|订阅|重置流量')


def ensure_mihomo():
    os.makedirs(WORK, exist_ok=True)
    if os.path.exists(MIHOMO):
        return
    print('downloading mihomo ...', flush=True)
    subprocess.run(['bash', '-c',
                    f"curl -sL --max-time 180 -o {MIHOMO}.gz '{MIHOMO_URL}' && gunzip -f {MIHOMO}.gz && chmod +x {MIHOMO}"],
                   check=True)


def parse_provider(path):
    txt = open(path, encoding='utf-8', errors='ignore').read()
    m = re.search(r'(?ms)^\[Proxy\]\n(.*?)^\[', txt)
    body = m.group(1) if m else txt
    out = []
    for line in body.splitlines():
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        name, rest = line.split('=', 1)
        name = name.strip()
        if SKIP.search(name):
            continue
        parts = [x.strip() for x in rest.split(',')]
        if len(parts) < 3:
            continue
        out.append((name, parts))
    return out


def to_proxy(name, parts):
    proto = parts[0].lower()
    server, port = parts[1], int(parts[2])
    pos, params = [], {}
    for x in parts[3:]:
        if '=' in x:
            k, v = x.split('=', 1)
            params[k.strip().lower()] = v.strip()
        else:
            pos.append(x)
    base = {'name': name, 'server': server, 'port': port}
    if proto == 'anytls':
        return {**base, 'type': 'anytls', 'password': pos[0], 'sni': params.get('sni'),
                'skip-cert-verify': params.get('skip-cert-verify') == 'true', 'udp': True}
    if proto == 'hysteria2':
        return {**base, 'type': 'hysteria2', 'password': params.get('password') or (pos[0] if pos else ''),
                'sni': params.get('sni'), 'skip-cert-verify': params.get('skip-cert-verify') == 'true', 'udp': True}
    if proto == 'shadowsocks':
        return {**base, 'type': 'ss', 'cipher': pos[0], 'password': pos[1], 'udp': True}
    if proto == 'vless':
        p = {**base, 'type': 'vless', 'uuid': pos[0], 'udp': True}
        sni = params.get('tls-name') or params.get('sni')
        if params.get('over-tls') == 'true' or params.get('public-key'):
            p['tls'] = True
        if sni:
            p['servername'] = sni
        if params.get('flow'):
            p['flow'] = params['flow']
        if params.get('public-key'):
            p['reality-opts'] = {'public-key': params['public-key'], 'short-id': params.get('short-id', '')}
            p['client-fingerprint'] = 'chrome'
        tr = (params.get('transport') or 'tcp').lower()
        if tr == 'ws':
            p['network'] = 'ws'
            p['ws-opts'] = {'path': params.get('path') or '/', 'headers': {'Host': params.get('host') or sni or server}}
        elif tr == 'grpc':
            p['network'] = 'grpc'
            p['grpc-opts'] = {'grpc-service-name': params.get('path') or ''}
        return p
    return None


def build_config(proxies):
    names = [p['name'] for p in proxies]
    cfg = {
        'mixed-port': 7899, 'allow-lan': False, 'mode': 'rule', 'log-level': 'warning',
        'external-controller': '127.0.0.1:19090',
        'proxies': proxies,
        'proxy-groups': [{'name': 'SCAN', 'type': 'select', 'proxies': names}],
        'rules': ['MATCH,SCAN'],
    }
    json.dump(cfg, open(CONF, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)


def wait_api(timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(API + '/version', timeout=1).read()
            return True
        except Exception:
            time.sleep(0.3)
    return False


def select(name):
    req = urllib.request.Request(API + '/proxies/SCAN', method='PUT',
                                 data=json.dumps({'name': name}).encode(),
                                 headers={'Content-Type': 'application/json'})
    urllib.request.urlopen(req, timeout=5).read()


def ipinfo(timeout=5):
    r = subprocess.run(['curl', '-s', '-x', PROXY, '--max-time', str(timeout),
                        'https://ipinfo.io/json'], capture_output=True, text=True)
    if r.returncode != 0 or not r.stdout.strip():
        return None
    try:
        return json.loads(r.stdout)
    except Exception:
        return None


def regex_escape(s):
    special = set('\\^$*+?()[]{}|.')
    return ''.join(('\\' + ch) if ch in special else ch for ch in s)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--loon-dir', default=os.path.expanduser('~/Library/Application Support/com.loon.Loon'))
    ap.add_argument('--filter', default='')
    ap.add_argument('--out', default=os.path.join(WORK, 'node-exit.tsv'))
    ap.add_argument('--max-seconds', type=int, default=400)
    args = ap.parse_args()

    nodes, seen = [], set()
    for path in sorted(glob.glob(os.path.join(args.loon_dir, 'remoteProxy', '*.list'))):
        for name, parts in parse_provider(path):
            if name in seen:
                continue
            seen.add(name)
            p = to_proxy(name, parts)
            if p:
                nodes.append(p)
    if args.filter:
        rx = re.compile(args.filter)
        nodes = [n for n in nodes if rx.search(n['name'])]
    if not nodes:
        print('no nodes found', file=sys.stderr)
        return 1

    USLIKE = re.compile('美国|US|圣何塞|洛杉矶|凤凰城|西雅图|芝加哥|达拉斯|波特兰|俄勒冈|费利蒙|硅谷|拉斯维加斯|圣克拉拉')
    nodes.sort(key=lambda n: (0 if USLIKE.search(n['name']) else 1, n['name']))
    ensure_mihomo()
    build_config(nodes)
    rep = open(args.out, 'w', encoding='utf-8')
    rep.write('name\tcountry\tcity\torg\tip\n')
    rep.flush()
    print(f'nodes: {len(nodes)}  (Loon must be OFF)', flush=True)
    proc = subprocess.Popen([MIHOMO, '-d', WORK, '-f', CONF])
    rows = []
    try:
        if not wait_api():
            print('mihomo API did not start', file=sys.stderr)
            return 1
        start = time.time()
        for i, n in enumerate(nodes, 1):
            if time.time() - start > args.max_seconds:
                print('time budget reached, stopping', flush=True)
                break
            try:
                select(n['name'])
                info = ipinfo()
            except Exception:
                info = None
            if info and info.get('country'):
                rows.append((n['name'], info.get('country', '?'), info.get('city', ''),
                             info.get('org', ''), info.get('ip', '')))
            else:
                rows.append((n['name'], 'FAIL', '', '', ''))
            print(f"{i:3}/{len(nodes)}  {rows[-1][1]:6}  {n['name'][:50]}", flush=True)
            rep.write('\t'.join(rows[-1]) + '\n')
            rep.flush()
            time.sleep(0.05)
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()

    rep.close()
    try:
        os.remove(CONF)          # 含节点密码，扫描结束即删除
    except OSError:
        pass

    us = [r[0] for r in rows if r[1] == 'US']
    print(f'\n真美国节点 {len(us)} 个：')
    for n in us:
        print('  ' + n)
    if us:
        key = '|'.join(regex_escape(n) for n in us)
        print('\n可粘贴到 Loon [Remote Filter] 的 NameRegex（节点改名后需重跑）：')
        print(f'真美国节点 = NameRegex, FilterKey = "^(?=.*({key})).*$"')
    print('\n报告:', args.out)
    return 0


if __name__ == '__main__':
    sys.exit(main())
