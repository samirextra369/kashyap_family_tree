#!/usr/bin/env python3
"""Mirror the backend civil date table into Flutter's offline calendar."""
import re
import sys
from pathlib import Path

CONFIDENCES = {'unverified', 'provisional', 'verified'}

root = Path(__file__).resolve().parents[1]
calendar_ts = (root / 'packages/localization/src/calendar.ts').read_text()
rows = re.findall(
    r"^\s*(\d{4}): \{ months: \[([\d, ]+)\], confidence: '([a-z]+)', source: '([a-z]+)' \},?$",
    calendar_ts,
    re.M,
)
anchor = re.search(r'BS_START_GREGORIAN_UTC = Date\.UTC\((\d+), (\d+), (\d+)\)', calendar_ts)
assert anchor and rows and all(len(row.split(',')) == 12 for _, row, _, _ in rows)
assert all(confidence in CONFIDENCES for _, _, confidence, _ in rows)
assert all(source for _, _, _, source in rows)
year, month, day = map(int, anchor.groups())
data = '// Generated from packages/localization/src/calendar.ts.\n'
data += f'final bsEpochAd = DateTime.utc({year}, {month+1}, {day});\n'
data += 'const bsMonths = <int, List<int>>{\n'
data += ''.join(f'  {y}: [{row}],\n' for y, row, _, _ in rows) + '};\n'
data += 'const bsYearConfidence = <int, String>{\n'
data += ''.join(f"  {y}: '{confidence}',\n" for y, _, confidence, _ in rows) + '};\n'
data += 'const bsYearSource = <int, String>{\n'
data += ''.join(f"  {y}: '{source}',\n" for y, _, _, source in rows) + '};\n'
output = root / 'apps/mobile/lib/services/bs_calendar_data.dart'
if '--check' in sys.argv:
    assert output.read_text() == data, 'Regenerate the offline BS calendar table (months, confidence, source)'
else:
    output.write_text(data)
