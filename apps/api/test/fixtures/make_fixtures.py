# Builds the spreadsheet fixtures used by test/imports.test.ts. Fake data only.
import io, zipfile, os
from openpyxl import Workbook
here = os.path.dirname(os.path.abspath(__file__))
def save(name, data): open(os.path.join(here, name), 'wb').write(data)

wb = Workbook(); ws = wb.active; ws.title = 'الموظفون'
ws.append(['الرقم الوظيفي', 'اسم الموظف', 'رقم الجوال', 'Email', 'تاريخ المباشرة', 'الفرع'])
ws.append(['101', 'سارة التجريبية', '0551234567', 'sara@example.test', '2025-01-15', 'RUH-01'])
ws.append(['102', '=HYPERLINK("http://evil.test","x")', '٠٥٥١٢٣٤٥٦٨', 'bad-email', '2025-13-40', 'NOPE'])
buf = io.BytesIO(); wb.save(buf); good = buf.getvalue(); save('good.xlsx', good)

def with_extra(name, payload, src=good):
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(src)) as zin, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist(): zout.writestr(item, zin.read(item.filename))
        zout.writestr(name, payload)
    return out.getvalue()
save('macro.xlsx', with_extra('xl/vbaProject.bin', b'\xd0\xcf\x11\xe0fake-vba'))
save('external.xlsx', with_extra('xl/externalLinks/externalLink1.xml', b'<externalLink/>'))
save('bomb.xlsx', with_extra('xl/worksheets/sheet9.xml', b'\0' * (60 * 1024 * 1024)))
save('not-a-workbook.zip', with_extra('readme.txt', b'hi', src=zipfile.ZipFile and (lambda: (lambda b: (zipfile.ZipFile(b, 'w').writestr('a.txt', 'x'), b)[1].getvalue())(io.BytesIO()))()))
save('arabic-cp1256.csv', 'الرقم;الاسم;الجوال\r\n7;نورة;0551112222\r\n'.encode('cp1256'))
save('quoted-utf8-bom.csv', '﻿الرقم,الاسم,ملاحظات\n8,"خالد, المثال","سطر أول\nسطر ثانٍ"\n'.encode('utf-8'))
save('renamed-exe.csv', b'MZ\x90\x00\x03\x00\x00\x00' + b'\x00' * 64)
print('fixtures written')
