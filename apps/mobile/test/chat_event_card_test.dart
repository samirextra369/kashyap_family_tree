import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:kashyap_mobile/screens/calendar_event_detail_screen.dart';
import 'package:kashyap_mobile/screens/chat_screen.dart';
import 'chat_outbox_test.dart' show conversation;
import 'chat_screen_test.dart' show ChatTestApi, FakeChatConnection;
import 'native_session_test.dart' show jsonResponse;

String _token(String user) =>
    'header.${base64Url.encode(utf8.encode(jsonEncode({'sub': user})))}.signature';

void main() {
  testWidgets(
      'chat renders available eventCard with title, date, location, RSVP and opens event on tap',
      (tester) async {
    final connection = FakeChatConnection();
    final requested = <String>[];
    final api = ChatTestApi(
      connection,
      MockClient((request) async {
        requested.add('${request.method} ${request.url.path}');
        if (request.url.path == '/calendar/events/evt-1') {
          return jsonResponse({
            'id': 'evt-1',
            'title': 'Fictional annual puja',
            'lifecycleState': 'ACTIVE',
            'startsAt': '2026-11-16T04:15:00Z',
            'solarDate': '2083-08-01',
            'canManage': false,
          });
        }
        return jsonResponse([]);
      }),
    )..setAuthToken(_token('viewer'));
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: ChatConversationScreen(
        api: api,
        conversation: const {
          'id': conversation,
          'title': 'Fictional family',
          'type': 'GROUP',
          'isParticipant': true,
        },
        userId: 'viewer',
      ),
    ));
    await tester.pump();
    connection.events.add({
      'type': 'snapshot',
      'conversationId': conversation,
      'typingUserIds': [],
      'messages': [
        {
          'id': 'msg-1',
          'senderUserId': 'other',
          'sequence': 1,
          'content': '',
          'isDeleted': false,
          'readByUserIds': [],
          'deliveredToUserIds': [],
          'eventCard': {
            'eventId': 'evt-1',
            'available': true,
            'title': 'Fictional annual puja',
            'startsAt': '2026-11-16T04:15:00Z',
            'solarDate': '2083-08-01',
            'isAllDay': false,
            'location': 'Kaskikot Hall',
            'myRsvp': 'GOING',
            'eventType': 'GENERAL_EVENT',
            'lifecycleState': 'ACTIVE',
          },
        },
      ],
    });
    await tester.pumpAndSettle();

    expect(find.text('Fictional annual puja'), findsOneWidget);
    expect(find.text('वि.सं. (BS): 2083-08-01'), findsOneWidget);
    expect(find.textContaining('2026-11-16 10:00'), findsOneWidget);
    expect(find.text('Location: Kaskikot Hall'), findsOneWidget);
    expect(find.text('My RSVP: Going'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('chat-event-card-evt-1')));
    await tester.pumpAndSettle();

    expect(requested, contains('GET /calendar/events/evt-1'));
    expect(
      tester
          .widget<CalendarEventDetailScreen>(
              find.byType(CalendarEventDetailScreen))
          .eventId,
      'evt-1',
    );
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets(
      'chat renders unavailable eventCard neutrally with no details and no navigation',
      (tester) async {
    final connection = FakeChatConnection();
    final requested = <String>[];
    final api = ChatTestApi(
      connection,
      MockClient((request) async {
        requested.add(request.url.path);
        return jsonResponse([]);
      }),
    )..setAuthToken(_token('viewer'));
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: ChatConversationScreen(
        api: api,
        conversation: const {
          'id': conversation,
          'title': 'Fictional family',
          'type': 'GROUP',
          'isParticipant': true,
        },
        userId: 'viewer',
      ),
    ));
    await tester.pump();
    connection.events.add({
      'type': 'snapshot',
      'conversationId': conversation,
      'typingUserIds': [],
      'messages': [
        {
          'id': 'msg-unavail',
          'senderUserId': 'other',
          'sequence': 1,
          'content': 'Check this',
          'isDeleted': false,
          'readByUserIds': [],
          'deliveredToUserIds': [],
          'eventCard': {
            'eventId': 'evt-hidden',
            'available': false,
            'title': 'Hidden title should not show',
            'location': 'Hidden location',
          },
        },
        {
          'id': 'msg-deleted',
          'senderUserId': 'other',
          'sequence': 2,
          'content': '',
          'isDeleted': true,
          'readByUserIds': [],
          'deliveredToUserIds': [],
          'eventCard': {
            'eventId': 'evt-del',
            'available': true,
            'title': 'Deleted event card should not show',
          },
        },
      ],
    });
    await tester.pumpAndSettle();

    expect(find.text('Event unavailable'), findsOneWidget);
    expect(find.text('Hidden title should not show'), findsNothing);
    expect(find.textContaining('Hidden location'), findsNothing);
    expect(find.text('Deleted event card should not show'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('chat-event-card-unavailable')));
    await tester.pumpAndSettle();
    expect(find.byType(CalendarEventDetailScreen), findsNothing);
    expect(requested, isEmpty);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets(
      'organizer Create event group posts to /chat/event-groups/:eventId and opens returned conversation',
      (tester) async {
    final connection = FakeChatConnection();
    var created = 0;
    final api = ChatTestApi(
      connection,
      MockClient((request) async {
        if (request.method == 'GET' &&
            request.url.path == '/calendar/events/evt-1') {
          return jsonResponse({
            'id': 'evt-1',
            'title': 'Fictional annual puja',
            'lifecycleState': 'ACTIVE',
            'canManage': true,
          });
        }
        if (request.method == 'GET' &&
            request.url.path == '/calendar/events/evt-1/history') {
          return jsonResponse([]);
        }
        if (request.method == 'POST' &&
            request.url.path == '/chat/event-groups/evt-1') {
          created++;
          return jsonResponse({
            'id': 'group-evt-1',
            'type': 'GROUP',
            'eventId': 'evt-1',
            'title': 'Event · Fictional annual puja',
            'description': '',
            'isParticipant': true,
            'myRole': 'OWNER',
            'version': 1,
            'memberCount': 3,
          }, 201);
        }
        return jsonResponse([]);
      }),
    )..setAuthToken(_token('organizer'));
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: CalendarEventDetailScreen(api: api, eventId: 'evt-1'),
    ));
    await tester.pumpAndSettle();

    final button = find.byKey(const ValueKey('detail-create-event-group'));
    expect(button, findsOneWidget);
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pumpAndSettle();

    expect(created, 1);
    final screen = tester.widget<ChatConversationScreen>(
        find.byType(ChatConversationScreen));
    expect(screen.conversation['id'], 'group-evt-1');
    expect(screen.conversation['type'], 'GROUP');

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets(
      'non-organizer does not see Create event group action on event detail',
      (tester) async {
    final api = ChatTestApi(
      FakeChatConnection(),
      MockClient((_) async => jsonResponse({
            'id': 'evt-1',
            'title': 'Fictional annual puja',
            'lifecycleState': 'ACTIVE',
            'canManage': false,
          })),
    )..setAuthToken(_token('invitee'));
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: CalendarEventDetailScreen(api: api, eventId: 'evt-1'),
    ));
    await tester.pumpAndSettle();

    expect(
        find.byKey(const ValueKey('detail-create-event-group')), findsNothing);
  });

  for (final scenario in const [
    (
      status: 403,
      message: 'You are not allowed to create a group for this event.',
    ),
    (
      status: 404,
      message: 'Event group is unavailable for this event.',
    ),
    (
      status: 409,
      message: 'Event group cannot be created in the current state.',
    ),
  ]) {
    testWidgets(
        'Create event group shows neutral message on ${scenario.status}',
        (tester) async {
      final api = ChatTestApi(
        FakeChatConnection(),
        MockClient((request) async {
          if (request.method == 'GET' &&
              request.url.path == '/calendar/events/evt-1') {
            return jsonResponse({
              'id': 'evt-1',
              'title': 'Fictional annual puja',
              'lifecycleState': 'ACTIVE',
              'canManage': true,
            });
          }
          if (request.method == 'GET' &&
              request.url.path == '/calendar/events/evt-1/history') {
            return jsonResponse([]);
          }
          return jsonResponse({'message': 'Internal raw detail'}, scenario.status);
        }),
      )..setAuthToken(_token('organizer'));
      addTearDown(api.dispose);

      await tester.pumpWidget(MaterialApp(
        home: CalendarEventDetailScreen(api: api, eventId: 'evt-1'),
      ));
      await tester.pumpAndSettle();

      final button = find.byKey(const ValueKey('detail-create-event-group'));
      await tester.ensureVisible(button);
      await tester.tap(button);
      await tester.pumpAndSettle();

      expect(find.byType(ChatConversationScreen), findsNothing);
      expect(find.text(scenario.message), findsOneWidget);
      expect(find.textContaining('Internal raw detail'), findsNothing);
    });
  }

  testWidgets(
      'late event group response cannot open a chat after session changes',
      (tester) async {
    final pending = Completer<void>();
    final api = ChatTestApi(
      FakeChatConnection(),
      MockClient((request) async {
        if (request.method == 'GET' &&
            request.url.path == '/calendar/events/evt-1') {
          return jsonResponse({
            'id': 'evt-1',
            'title': 'Fictional annual puja',
            'lifecycleState': 'ACTIVE',
            'canManage': true,
          });
        }
        if (request.method == 'GET' &&
            request.url.path == '/calendar/events/evt-1/history') {
          return jsonResponse([]);
        }
        await pending.future;
        return jsonResponse({
          'id': 'group-evt-1',
          'type': 'GROUP',
          'title': 'Event · Fictional annual puja',
          'isParticipant': true,
        }, 201);
      }),
    )..setAuthToken(_token('organizer'));
    addTearDown(api.dispose);

    await tester.pumpWidget(MaterialApp(
      home: CalendarEventDetailScreen(api: api, eventId: 'evt-1'),
    ));
    await tester.pumpAndSettle();

    final button = find.byKey(const ValueKey('detail-create-event-group'));
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pump();
    api.setAuthToken(_token('replacement'));
    pending.complete();
    await tester.pumpAndSettle();

    expect(find.byType(ChatConversationScreen), findsNothing);
    expect(find.textContaining('Session changed; reopen the calendar'),
        findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
