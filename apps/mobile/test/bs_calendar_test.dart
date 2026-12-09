import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:kashyap_mobile/services/bs_calendar.dart';
import 'package:kashyap_mobile/services/bs_calendar_data.dart';

void main() {
  test('Bhadra 2083 starts on the reference Monday', () {
    final ad = const BsDay(2083, 5, 1).ad!;
    expect(ad, DateTime.utc(2026, 8, 17));
    expect(ad.weekday, DateTime.monday);
    expect(BsDay.fromAd(ad)?.iso, '2083-05-01');
  });

  test('Nepal midnight advances the day, including at BS year boundary', () {
    final first = const BsDay(2083, 1, 1).ad!;
    final midnight = first.subtract(const Duration(hours: 5, minutes: 45));
    expect(BsDay.today(midnight)?.iso, '2083-01-01');
    expect(
        BsDay.today(midnight.subtract(const Duration(seconds: 1)))?.year, 2082);
  });

  test('round trips AD leap day and rejects unsupported BS dates', () {
    final leap = DateTime.utc(2024, 2, 29);
    expect(BsDay.fromAd(leap)?.ad, leap);
    expect(const BsDay(2083, 5, 33).ad, isNull);
    expect(const BsDay(2091, 1, 1).ad, isNull);
    expect(BsDay.fromAd(DateTime.utc(1943, 4, 13)), isNull);
  });

  test('validates the entire table range and accepts a full BS date', () {
    expect(BsDay.first.iso, '2000-01-01');
    expect(BsDay.last.iso, '2090-12-30');
    expect(BsDay.fromAd(BsDay.last.ad!)?.iso, BsDay.last.iso);
    expect(BsDay.fromAd(BsDay.last.ad!.add(const Duration(days: 1))), isNull);
    expect(BsDay.parse(' २०५८-११-२३ ')?.iso, '2058-11-23');
    expect(BsDay.parse('2058-11-23')?.iso, '2058-11-23');
    expect(BsDay.parse('2058'), isNull);
    expect(BsDay.parse('2058-11-32'), isNull);
    expect(BsDay.parse('2091-01-01'), isNull);
  });

  group('generated Dart table agrees with the TypeScript source', () {
    final tsYears = _parseTsYears(_readCalendarTs());

    test('covers exactly the same years as calendar.ts', () {
      expect(tsYears.keys.toSet(), bsMonths.keys.toSet());
      expect(tsYears.keys.toSet(), bsYearConfidence.keys.toSet());
      expect(tsYears.keys.toSet(), bsYearSource.keys.toSet());
    });

    test('month lengths agree for every year', () {
      for (final entry in tsYears.entries) {
        expect(bsMonths[entry.key], entry.value.months,
            reason: 'BS ${entry.key} month lengths');
      }
    });

    test('confidence and source agree for every year', () {
      for (final entry in tsYears.entries) {
        expect(bsYearConfidence[entry.key], entry.value.confidence,
            reason: 'BS ${entry.key} confidence');
        expect(bsYearSource[entry.key], entry.value.source,
            reason: 'BS ${entry.key} source');
      }
    });

    test('current dataset is unverified with an unknown source (CAL-02)', () {
      for (final year in bsMonths.keys) {
        expect(bsYearConfidence[year], 'unverified',
            reason: 'BS $year confidence');
        expect(bsYearSource[year], 'unknown', reason: 'BS $year source');
      }
    });
  });
}

String _readCalendarTs() {
  var dir = Directory.current;
  for (var i = 0; i < 6; i++) {
    final candidate = File('${dir.path}/packages/localization/src/calendar.ts');
    if (candidate.existsSync()) return candidate.readAsStringSync();
    dir = dir.parent;
  }
  throw StateError(
    'packages/localization/src/calendar.ts not found from ${Directory.current.path}',
  );
}

final _tsYearRow = RegExp(
  r"^\s*(\d{4}): \{ months: \[([\d, ]+)\], confidence: '([a-z]+)', source: '([a-z]+)' \},?$",
  multiLine: true,
);

class _TsYear {
  _TsYear(this.months, this.confidence, this.source);

  final List<int> months;
  final String confidence;
  final String source;
}

Map<int, _TsYear> _parseTsYears(String source) {
  final years = <int, _TsYear>{};
  for (final match in _tsYearRow.allMatches(source)) {
    years[int.parse(match.group(1)!)] = _TsYear(
      match.group(2)!.split(',').map((days) => int.parse(days.trim())).toList(),
      match.group(3)!,
      match.group(4)!,
    );
  }
  return years;
}
