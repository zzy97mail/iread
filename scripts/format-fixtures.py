"""Create small, two-page test books with no downloaded assets."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
from struct import pack
from zlib import compress, crc32

dest = Path(__file__).resolve().parents[1] / 'web/fixtures'
fb2 = '''<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
<description><title-info><book-title>沿溪</book-title><lang>zh</lang></title-info></description>
<body><section><title><p>第一章</p></title><p>沿溪过石桥。</p></section>
<section><title><p>第二章</p></title><p>桥边有一盏灯。</p></section></body></FictionBook>'''
(dest / 'river.fb2').write_bytes(fb2.encode())
with ZipFile(dest / 'stream.fbz', 'w', ZIP_DEFLATED) as z:
    z.writestr('stream.fb2', fb2)


def chunk(tag, data):
    return pack('>I', len(data)) + tag + data + pack('>I', crc32(tag + data))


with ZipFile(dest / 'bridge.cbz', 'w', ZIP_DEFLATED) as z:
    for n, width in [(10, 320), (2, 300)]:
        header = pack('>IIBBBBB', width, 480, 8, 0, 0, 0, 0)
        rows = b''.join(b'\0' + bytes([40 if y % (n*12) < 5 else 240]) * width for y in range(480))
        z.writestr(f'{n}.png', b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', compress(rows)) + chunk(b'IEND', b''))

objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>']
for page in (1, 2):
    stream = f'BT /F1 20 Tf 48 320 Td (River page {page}) Tj ET\n'
    objects += [f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 480] /Resources << /Font << /F1 7 0 R >> >> /Contents {2*page+2} 0 R >>',
                f'<< /Length {len(stream)} >>\nstream\n{stream}endstream']
objects.append('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
pdf = '%PDF-1.4\n'
xref = 'xref\n0 8\n0000000000 65535 f \n'
for i, obj in enumerate(objects, 1):
    xref += f'{len(pdf):010} 00000 n \n'
    pdf += f'{i} 0 obj\n{obj}\nendobj\n'
pdf += xref + f'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n{len(pdf)}\n%%EOF\n'
(dest / 'lamp.pdf').write_bytes(pdf.encode())
