"""Makes data/life-table-ja-2024.json from the abridged life table of the Ministry of Health,
Labour and Welfare (terms and credit: data/ATTRIBUTION.md). The spreadsheet itself is not kept in
the repository.

    python -I tools/life-table/fetch.py <empty folder for the download>

Needs openpyxl. An already downloaded file in that folder is used again, if its checksum fits.
"""

import hashlib
import json
import math
import pathlib
import sys
import urllib.request

import openpyxl

URL = "https://www.mhlw.go.jp/toukei/saikin/hw/life/life24/xls/life24-12.xlsx"
MD5 = "d204453fe1f0301149c01bdae48c4ff5"
LAST = 105  # the open-ended last row: everybody still alive at 105
OUT = pathlib.Path(__file__).resolve().parents[2] / "data" / "life-table-ja-2024.json"


def yearly(sheet) -> list[int]:
    """The chance to die within the year, in 1/100000, for ages 0..105."""
    q: dict[int, int] = {}
    for row in sheet.iter_rows(values_only=True):
        cells = [c for c in row if c is not None]
        name = str(cells[0]) if cells else ""
        if len(cells) != 7 or not name.endswith("年") or not name[:-1].isdigit():
            continue
        age = int(name[:-1])
        if age in q:
            sys.exit(f"{sheet.title}: age {age} is there twice")
        if age == LAST:
            # The table says 1 here, for "dies some day". A constant force of 1 / (years left to
            # live) gives a yearly chance that carries on from the row before.
            if cells[1] != 1:
                sys.exit(f"{sheet.title}: the last row is not the open-ended one")
            q[age] = round((1 - math.exp(-1 / cells[6])) * 100000)
        else:
            q[age] = round(cells[1] * 100000)
            if abs(q[age] - cells[1] * 100000) > 1e-6:
                sys.exit(f"{sheet.title}: age {age} has more than five decimals")
    if sorted(q) != list(range(LAST + 1)):
        sys.exit(f"{sheet.title}: ages missing")
    return [q[a] for a in range(LAST + 1)]


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    path = pathlib.Path(sys.argv[1]) / "life24-12.xlsx"
    if not path.exists():
        with urllib.request.urlopen(URL, timeout=60) as r:
            path.write_bytes(r.read())
    if hashlib.md5(path.read_bytes()).hexdigest() != MD5:
        sys.exit(f"{path} is not the file this was written for")
    book = openpyxl.load_workbook(path, data_only=True)
    if len(book.worksheets) != 2 or "男" not in book.worksheets[0].title or "女" not in book.worksheets[1].title:
        sys.exit("expected two sheets, men and women")
    men, women = (yearly(s) for s in book.worksheets)
    # The plain average of the two, in millionths: a whole number, as both are in 1/100000.
    mean = [(m + w) * 5 for m, w in zip(men, women)]
    rows = [", ".join(str(x) for x in mean[i : i + 10]) for i in range(0, len(mean), 10)]
    head = {
        "source": "「令和6年簡易生命表」（厚生労働省）を加工して作成。data/ATTRIBUTION.md",
        "url": URL,
        "about": "1 年の間に亡くなる確率（100 万分の 1）。0 歳から 1 歳刻み、男女の単純平均。最後の 105 は 105 歳以上",
    }
    text = json.dumps(head, ensure_ascii=False, indent=2)[:-2]
    text += ',\n  "yearly_e6_by_age": [\n    ' + ",\n    ".join(rows) + "\n  ]\n}\n"
    json.loads(text)
    OUT.write_bytes(text.encode("utf-8"))
    print(f"{OUT.name}: {len(mean)} ages")


main()
