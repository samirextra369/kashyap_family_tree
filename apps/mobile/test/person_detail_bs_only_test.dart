import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:kashyap_mobile/models/person.dart';
import 'package:kashyap_mobile/screens/person_detail_screen.dart';
import 'package:kashyap_mobile/services/genealogy_api_service.dart';
import 'chat_outbox_test.dart' show MemoryChatOutboxStore;
import 'native_session_test.dart' show MemorySessionStore, jsonResponse;

void main() {
  test('PersonDetail.fromJson retains BS-only labels and suppresses AD fields when bsOnly is true', () {
    final detail = PersonDetail.fromJson({
      'id': 'p-bs-only',
      'primaryNameNepali': 'रमाकान्त अधिकारी (परीक्षण)',
      'primaryNameEnglish': 'Ramakanta Adhikari (Synthetic Test)',
      'gender': 'MALE',
      'livingStatus': 'DECEASED',
      'birthYearBs': 1985,
      'birthYearAd': 1928,
      'birthDateBs': '1985-05-10',
      'birthDateAd': '1928-08-25',
      'birthDateBsOnly': true,
      'birthDateLabel': '1985-05-10 BS (BS only)',
      'deathYearBs': 2095,
      'deathDateBs': '2095-01-15',
      'deathDateAd': '2038-04-28',
      'deathDateBsOnly': true,
      'deathDateLabel': '2095-01-15 BS (BS only)',
    });

    expect(detail.birthDateBsOnly, isTrue);
    expect(detail.birthDateLabel, '1985-05-10 BS (BS only)');
    expect(detail.birthDateAd, isNull);
    expect(detail.birthYearAd, isNull);
    expect(detail.deathDateBsOnly, isTrue);
    expect(detail.deathDateLabel, '2095-01-15 BS (BS only)');
    expect(detail.deathDateAd, isNull);
  });

  testWidgets('PersonDetailScreen renders server birthDateLabel and deathDateLabel without computing AD', (tester) async {
    final api = GenealogyApiService(
      sessionStore: MemorySessionStore(),
      chatOutboxStore: MemoryChatOutboxStore(),
      client: MockClient((request) async {
        expect(request.url.path, '/genealogy/people/p-bs-only');
        return jsonResponse({
          'id': 'p-bs-only',
          'primaryNameNepali': 'रमाकान्त अधिकारी (परीक्षण)',
          'primaryNameEnglish': 'Ramakanta Adhikari (Synthetic Test)',
          'gender': 'MALE',
          'livingStatus': 'DECEASED',
          'birthYearBs': 1985,
          'birthDateBs': '1985-05-10',
          'birthDateBsOnly': true,
          'birthDateLabel': '1985-05-10 BS (BS only)',
          'deathYearBs': 2095,
          'deathDateBs': '2095-01-15',
          'deathDateBsOnly': true,
          'deathDateLabel': '2095-01-15 BS (BS only)',
        });
      }),
    )..setAuthToken('mock');
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: PersonDetailScreen(personId: 'p-bs-only', apiService: api),
    ));
    await tester.pumpAndSettle();

    expect(find.text('1985-05-10 BS (BS only)'), findsOneWidget);
    expect(find.text('2095-01-15 BS (BS only)'), findsOneWidget);
    expect(find.textContaining('1928'), findsNothing);
    expect(find.textContaining('2038'), findsNothing);
    expect(find.textContaining('AD'), findsNothing);
  });

  testWidgets('PersonDetailScreen falls back to BS-only suffix if label is absent and leaves normal BS dates unchanged', (tester) async {
    final api = GenealogyApiService(
      sessionStore: MemorySessionStore(),
      chatOutboxStore: MemoryChatOutboxStore(),
      client: MockClient((_) async => jsonResponse({
        'id': 'p-mixed',
        'primaryNameNepali': 'देवकी अधिकारी (परीक्षण)',
        'gender': 'FEMALE',
        'livingStatus': 'DECEASED',
        'birthYearBs': 1970,
        'birthDateBs': '1970-02-04',
        'birthDateBsOnly': true,
        'deathYearBs': 2050,
        'deathDateBs': '2050-11-12',
        'deathDateBsOnly': false,
      })),
    )..setAuthToken('mock');
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: PersonDetailScreen(personId: 'p-mixed', apiService: api),
    ));
    await tester.pumpAndSettle();

    expect(find.text('1970-02-04 BS (BS only)'), findsOneWidget);
    expect(find.text('2050-11-12'), findsOneWidget);
    expect(find.text('2050-11-12 BS (BS only)'), findsNothing);
  });
}
