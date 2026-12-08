import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:kashyap_mobile/screens/chat_screen.dart';
import 'package:kashyap_mobile/screens/chat_group_management_screen.dart';
import 'package:kashyap_mobile/screens/community_screen.dart';
import 'package:kashyap_mobile/screens/my_claims_screen.dart';
import 'package:kashyap_mobile/services/genealogy_api_service.dart';

import 'heritage_ui_test.dart' show capture, shell, snapshots;
import 'native_session_test.dart' show MemorySessionStore;

void main() {
  setUpAll(() async {
    if (snapshots.isEmpty) return;
    await (FontLoader('MaterialIcons')
          ..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf')))
        .load();
    for (final family in ['Inter', 'PlayfairDisplay', 'NotoSansDevanagari']) {
      await (FontLoader(family)
            ..addFont(rootBundle.load('assets/fonts/$family.ttf')))
          .load();
    }
  });
  for (final (name, path) in [
    ('Messages', '/chat/conversations'),
    ('Community', '/community/posts'),
    ('Reels', '/community/reels'),
  ]) {
    testWidgets(
        '$name guides unlinked and pending members, then shows approved content',
        (tester) async {
      await tester.binding.setSurfaceSize(const Size(390, 844));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final screenshotName = switch (name) {
        'Community' => '03-community',
        'Reels' => '04-reels',
        _ => '08-messages',
      };
      var pending = false;
      var admitted = false;
      var findFamily = 0;
      final requested = <String>[];
      final fixture = switch (name) {
        'Messages' => {
            'title': 'Fictional branch conversation',
            'type': 'FAMILY_BRANCH',
            'isParticipant': true,
            'unreadCount': 2,
          },
        'Community' || 'Reels' => {
            'title': 'Fictional family gathering',
            'content': 'A fictional account of a family event.',
            'moderationStatus': 'PUBLISHED',
            'likesCount': 0,
            'commentsCount': 0,
            if (name == 'Reels') 'reel': {'durationSeconds': 18},
          },
        _ => throw StateError('Unknown social surface'),
      };
      final api = GenealogyApiService(
        sessionStore: MemorySessionStore(),
        client: MockClient((request) async {
          expect(request.method, 'GET');
          final requestPath = request.url.path;
          if (requestPath == '/capabilities') {
            return http.Response('{"communityReels":true,"chatCalls":false}', 200);
          }
          requested.add(requestPath);
          if (requestPath.endsWith('/claims/mine')) {
            return http.Response(
                jsonEncode({
                  'items': [
                    if (pending)
                      {'id': 'fictional-claim', 'status': 'PENDING_TIER1'},
                  ],
                  'nextCursor': null,
                }),
                200);
          }
          if (requestPath.endsWith('/profile/me')) {
            return http.Response('{"id":"fictional-member"}', 200);
          }
          if (requestPath.endsWith('/genealogy/branches')) {
            return http.Response(
                '[{"id":"fictional-branch","nameNepali":"Sample branch"}]', 200);
          }
          expect(requestPath, endsWith(path));
          return admitted
              ? http.Response(
                  jsonEncode([
                    {'id': 'fictional-row', ...fixture}
                  ]),
                  200)
              : http.Response(
                  '{"message":"Verified community membership is required"}',
                  403);
        }),
      );
      api.setAuthToken('fictional-member-token');
      addTearDown(api.dispose);

      await tester.pumpWidget(shell(
        name == 'Messages'
            ? ChatScreen(apiService: api, onFindFamily: () => findFamily++)
            : CommunityScreen(
                apiService: api,
                reelsOnly: name == 'Reels',
                onFindFamily: () => findFamily++),
      ));
      await tester.pumpAndSettle();
      expect(requested.first, endsWith(path));
      expect(find.text('Link your family record'), findsOneWidget);
      await capture(tester, '$screenshotName-unlinked');
      expect(find.byType(FloatingActionButton), findsNothing);
      expect(find.byTooltip('Create a group'), findsNothing);
      await tester.tap(find.text('Find my family'));
      expect(findFamily, 1);

      pending = true;
      await tester.tap(find.text('Check access again'));
      await tester.pumpAndSettle();
      expect(find.text('Your family link is under review'), findsOneWidget);
      await capture(tester, '$screenshotName-pending');
      expect(find.text('Find my family'), findsNothing);
      expect(find.byType(FloatingActionButton), findsNothing);
      await tester.tap(find.text('View review status'));
      await tester.pumpAndSettle();
      expect(find.byType(MyClaimsScreen), findsOneWidget);

      admitted = true;
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(find.text(fixture['title'] as String), findsOneWidget);
      await capture(tester, '$screenshotName-verified');
      expect(find.byType(FloatingActionButton), findsOneWidget);
      if (name == 'Messages') {
        await tester.enterText(find.byType(TextField), 'no match');
        await tester.pumpAndSettle();
        expect(find.text('No matching conversations.'), findsOneWidget);
        final groups = find.byTooltip('Create a group');
        expect(groups, findsOneWidget);
        await tester.tap(groups);
        await tester.pumpAndSettle();
        await tester.tap(find.text('Create private group'));
        await tester.pumpAndSettle();
        expect(find.byType(PrivateChatGroupDialog), findsOneWidget);
        await capture(tester, '09-private-group-verified');
        Navigator.of(tester.element(find.byType(PrivateChatGroupDialog))).pop();
        await tester.pumpAndSettle();
        await tester.tap(groups);
        await tester.pumpAndSettle();
        await tester.tap(find.text('Create branch group'));
        await tester.pumpAndSettle();
        expect(find.text('शाखा समूह (Branch group)'), findsOneWidget);
        await capture(tester, '10-branch-group-verified');
        Navigator.of(tester.element(find.byType(AlertDialog))).pop();
        await tester.pumpAndSettle();
      }
      if (name == 'Reels') {
        expect(find.text('Play reel · 18 s'), findsOneWidget);
      }

      api.setAuthToken(null);
      await tester.pumpAndSettle();
      expect(find.text(fixture['title'] as String), findsNothing);
      expect(find.text('Sign in to continue'), findsOneWidget);
      expect(find.byType(FloatingActionButton), findsNothing);
    });
  }
}
