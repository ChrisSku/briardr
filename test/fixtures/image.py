#!/usr/bin/env python3
# An agent that shows an image as Claude Code does (the kitty graphics protocol's Unicode placeholders): a PNG,
# red on the left and blue on the right, sent in chunks and shown in 10x4 cells at the top left. Each Enter
# sends it again; `-` makes it 6x2, which sends only the new size; `s` scrolls a row; `c` clears the screen.
import base64
import os
import struct
import sys
import tty
import zlib

ID = 0x59D939
MARKS = '\u0305\u030d\u030e\u0310\u0312\u033d\u033e\u033f\u0346\u034a'
W, H = 200, 160


def chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))


# Not compressed, so it takes several chunks.
rows = (b'\0' + b'\xff\0\0' * (W // 2) + b'\0\0\xff' * (W // 2)) * H
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows, 0)) + chunk(b'IEND', b'')


def write(s):
    data = s.encode()
    while data:
        data = data[os.write(1, data):]


def show(cols, lines):
    write('\x1b[2J\x1b[H')
    for r in range(lines):
        write(f'\x1b[38;2;{ID >> 16};{ID >> 8 & 255};{ID & 255}m' + ''.join(f'\U0010eeee{MARKS[r]}{MARKS[c]}' for c in range(cols)) + '\x1b[0m|\r\n')
    write('shown\r\n')


tty.setraw(0)
write('\x1b]7501;state=working:app=claude-code\x1b\\ready\r\n')
while True:
    key = os.read(0, 1)
    if key == b'\r':
        data = base64.b64encode(png).decode()
        parts = [data[i:i + 4096] for i in range(0, len(data), 4096)]
        for i, part in enumerate(parts):
            more = int(i < len(parts) - 1)
            write((f'\x1b_Ga=T,U=1,q=2,f=100,i={ID},c=10,r=4,p=1,m={more};' if i == 0 else f'\x1b_Gm={more},q=2;') + part + '\x1b\\')
        show(10, 4)
    elif key == b'-':
        write(f'\x1b_Ga=p,U=1,q=2,i={ID},c=6,r=2,p=1\x1b\\')
        show(6, 2)
    elif key == b's':
        write('\x1b[999;1H\n')
    elif key == b'c':
        write('\x1b[2J\x1b[H')
    elif not key or key == b'\x03':
        sys.exit()
