import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:kashyap_mobile/screens/account_deletion_screen.dart';
import 'package:kashyap_mobile/screens/member_account_screen.dart';
import 'package:kashyap_mobile/screens/profile_privacy_screen.dart';
import 'package:kashyap_mobile/services/genealogy_api_service.dart';
import 'package:kashyap_mobile/widgets/profile_photo_editor.dart';
import 'native_session_test.dart' show jsonResponse;

String accountToken(String owner) =>
    'fixture.${base64Url.encode(utf8.encode(jsonEncode({
          'sub': owner
        })))}.fixture';

Map<String, dynamic> privateProfile(String owner) => {
      'personId': 'fictional-person',
      'avatarAssetId': '$owner-private-avatar',
      'person': {
        'currentAddress': '$owner-private-address',
        'occupation': '$owner-private-occupation',
        'education': '$owner-private-education',
        'biography': '$owner-private-biography',
      },
      'privacy': {
        'profileVisibility': 'PRIVATE',
        'contactVisibility': 'PRIVATE',
        'addressVisibility': 'PRIVATE',
      },
    };

// Fake profile callbacks deliberately bypass the transport's generation fence:
// these regressions verify that the displayed form has its own session fence.
class SessionProfileApi extends GenealogyApiService {
  final Future<Map<String, dynamic>> Function() readProfile;
  Future<Map<String, dynamic>> Function()? finishSave;
  final writes = <Map<String, dynamic>>[];
  int reads = 0;
  SessionProfileApi(this.readProfile)
      : super(
            client:
                MockClient((_) async => jsonResponse({'status': 'FAILED'})));

  @override
  Future<Map<String, dynamic>> getMyProfile() {
    reads++;
    return readProfile();
  }

  @override
  Future<Map<String, dynamic>> updateProfileDetails({
    String? occupation,
    String? education,
    String? biography,
    String? currentAddress,
    Map<String, dynamic>? privacy,
  }) async {
    writes.add({
      'owner': chatAccountId,
      'currentAddress': currentAddress,
      'occupation': occupation,
      'education': education,
      'biography': biography,
      'privacy': Map<String, dynamic>.from(privacy ?? {}),
    });
    return finishSave == null ? {} : await finishSave!();
  }
}

const saveLabel = 'Save changes';
const sessionLabel = 'Your session changed. Sign in and reopen your profile.';
const successLabel = 'Changes saved.';

void expectExpired(WidgetTester tester) {
  expect(find.text(sessionLabel), findsOneWidget);
  expect(find.textContaining('A-private-'), findsNothing);
  expect(find.byType(TextField), findsNothing);
  expect(find.byKey(const ValueKey('profileVisibility')), findsNothing);
  expect(find.byType(ProfilePhotoEditor), findsNothing);
  expect(find.byKey(const Key('analytics-opt-out-toggle')), findsNothing);
  expect(find.text(saveLabel), findsNothing);
  expect(
      tester
          .widget<IconButton>(find.byKey(const Key('account-deletion-open')))
          .onPressed,
      isNull);
}

void main() {
  testWidgets(
      'unlinked profile keeps details editable without sharing controls',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('personId')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'PUBLIC',
        'contactVisibility': 'PUBLIC',
        'addressVisibility': 'PUBLIC',
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);
    await tester
        .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
    await tester.pumpAndSettle();
    expect(
        find.textContaining('stay off the community profile'), findsOneWidget);
    expect(find.byKey(const ValueKey('profileVisibility')), findsNothing);
    expect(find.text('Public'), findsNothing);
    final save = find.byKey(const Key('profile-privacy-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.single['privacy'], isEmpty);
    expect(find.text(successLabel), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('unavailable visibility is disabled and omitted from the save',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'PRIVATE',
        'addressVisibility': 'LEGACY'
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);
    await tester
        .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
    await tester.pumpAndSettle();
    final contact = find.byKey(const ValueKey('contactVisibility'));
    expect(tester.widget<DropdownButtonFormField<dynamic>>(contact).onChanged,
        isNull);
    final scope = find.byKey(const ValueKey('profileVisibility'));
    await tester.ensureVisible(scope);
    await tester.tap(scope);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Verified immediate family').last);
    await tester.pumpAndSettle();
    final save = find.byKey(const Key('profile-privacy-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.single['privacy'],
        {'profileVisibility': 'IMMEDIATE_FAMILY'});
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
      'RELATIVES scope appears between IMMEDIATE_FAMILY and VERIFIED_COMMUNITY and saves',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'RELATIVES',
        'contactVisibility': 'PRIVATE',
        'addressVisibility': 'IMMEDIATE_FAMILY',
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);
    await tester
        .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
    await tester.pumpAndSettle();
    expect(find.text('Relatives'), findsOneWidget);
    expect(
        find.textContaining('within N generations as configured'), findsWidgets);

    final contact = find.byKey(const ValueKey('contactVisibility'));
    await tester.ensureVisible(contact);
    await tester.tap(contact);
    await tester.pumpAndSettle();

    final familyY =
        tester.getTopLeft(find.text('Verified immediate family').last).dy;
    final relativesY = tester.getTopLeft(find.text('Relatives').last).dy;
    final communityY =
        tester.getTopLeft(find.text('Verified community').last).dy;
    expect(familyY, lessThan(relativesY));
    expect(relativesY, lessThan(communityY));

    await tester.tap(find.text('Relatives').last);
    await tester.pumpAndSettle();
    final save = find.byKey(const Key('profile-privacy-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.single['privacy'], {'contactVisibility': 'RELATIVES'});
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
      'unknown server visibility stays untouched on save unless user changes it',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'PRIVATE',
        'contactVisibility': 'FUTURE_SCOPE',
        'addressVisibility': 'LEGACY',
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);
    await tester
        .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
    await tester.pumpAndSettle();

    final save = find.byKey(const Key('profile-privacy-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.single['privacy'], isEmpty);

    final address = find.byKey(const ValueKey('addressVisibility'));
    await tester.ensureVisible(address);
    await tester.tap(address);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Relatives').last);
    await tester.pumpAndSettle();

    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.last['privacy'], {'addressVisibility': 'RELATIVES'});
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('RELATIVES renders Nepali label when Nepali locale is active',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'RELATIVES',
        'contactVisibility': 'PRIVATE',
        'addressVisibility': 'PRIVATE',
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);
    await tester.pumpWidget(MaterialApp(
      locale: const Locale('ne'),
      localizationsDelegates: GlobalMaterialLocalizations.delegates,
      supportedLocales: const [Locale('en'), Locale('ne')],
      home: ProfilePrivacyScreen(apiService: api),
    ));
    await tester.pumpAndSettle();
    expect(find.text('नातेदार'), findsOneWidget);
    expect(find.text('एप सुधार गर्न मद्दत गर्नुहोस् (अनाम प्रयोग संख्या)'),
        findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
      'analytics opt-out toggle reflects server state and sends analyticsOptOut only when changed',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('personId')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'PRIVATE',
        'contactVisibility': 'PRIVATE',
        'addressVisibility': 'PRIVATE',
        'analyticsOptOut': false,
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);

    await tester
        .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
    await tester.pumpAndSettle();

    final toggle = find.byKey(const Key('analytics-opt-out-toggle'));
    expect(toggle, findsOneWidget);
    expect(find.text('Help improve the app (anonymous usage counts)'),
        findsOneWidget);
    expect(tester.widget<SwitchListTile>(toggle).value, isTrue);

    await tester.ensureVisible(toggle);
    await tester.tap(toggle);
    await tester.pumpAndSettle();
    expect(tester.widget<SwitchListTile>(toggle).value, isFalse);

    final save = find.byKey(const Key('profile-privacy-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.single['privacy'], {'analyticsOptOut': true});
    expect(find.text(successLabel), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
      'opted-out account shows toggle off and toggling back on saves analyticsOptOut false',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('avatarAssetId')
      ..['privacy'] = {
        'profileVisibility': 'PRIVATE',
        'contactVisibility': 'PRIVATE',
        'addressVisibility': 'PRIVATE',
        'analyticsOptOut': true,
      };
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);

    await tester
        .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
    await tester.pumpAndSettle();

    final toggle = find.byKey(const Key('analytics-opt-out-toggle'));
    expect(tester.widget<SwitchListTile>(toggle).value, isFalse);

    await tester.ensureVisible(toggle);
    await tester.tap(toggle);
    await tester.pumpAndSettle();
    expect(tester.widget<SwitchListTile>(toggle).value, isTrue);

    final save = find.byKey(const Key('profile-privacy-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.writes.single['privacy'], {'analyticsOptOut': false});

    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('fresh email account can reach privacy without a family link',
      (tester) async {
    final profile = privateProfile('A')
      ..remove('personId')
      ..remove('avatarAssetId')
      ..['isPhoneVerified'] = false;
    final api = SessionProfileApi(() async => profile)
      ..setAuthToken(accountToken('A'));
    addTearDown(api.dispose);
    await tester.pumpWidget(MaterialApp(home: MemberAccountScreen(api: api)));
    await tester.pumpAndSettle();
    expect(find.text('Family link incomplete'), findsOneWidget);
    expect(find.text('Accept family invitation'), findsOneWidget);
    expect(find.text('Check family link requests'), findsOneWidget);
    final privacy = find.text('Profile privacy');
    await tester.scrollUntilVisible(
      privacy,
      150,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.ensureVisible(privacy);
    await tester.pumpAndSettle();
    await tester.tap(privacy.hitTestable());
    await tester.pumpAndSettle();
    expect(find.byType(ProfilePrivacyScreen), findsOneWidget);
    expect(find.byKey(const ValueKey('profileVisibility')), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  group(
      'Profile form session isolation (fake callbacks; not real-device acceptance)',
      () {
    testWidgets(
        'replacement clears loaded private state synchronously and stale actions cannot patch B',
        (tester) async {
      final api = SessionProfileApi(() async => privateProfile('A'))
        ..setAuthToken(accountToken('A'));
      addTearDown(api.dispose);
      await tester
          .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
      await tester.pumpAndSettle();
      expect(find.text('A-private-address'), findsOneWidget);
      expect(
          tester
              .widget<ProfilePhotoEditor>(find.byType(ProfilePhotoEditor))
              .initialAsset,
          'A-private-avatar');
      final controllers = tester
          .widgetList<TextField>(find.byType(TextField))
          .map((field) => field.controller!)
          .toList();
      final staleSave = tester
          .widget<ElevatedButton>(
              find.widgetWithText(ElevatedButton, saveLabel))
          .onPressed!;
      final staleDelete = tester
          .widget<IconButton>(find.byKey(const Key('account-deletion-open')))
          .onPressed!;
      final scope = find.byKey(const ValueKey('profileVisibility'));
      final dynamic oldScopeField = tester.widget(scope);
      final staleScope = oldScopeField.onChanged as Function;
      final oldValue = tester.state<FormFieldState<dynamic>>(scope).value;

      api.setAuthToken(accountToken('B'));
      expect(
          controllers.every((controller) => controller.text.isEmpty), isTrue);
      staleSave();
      staleDelete();
      staleScope(oldValue);
      await tester.pumpAndSettle();
      expectExpired(tester);
      expect(api.writes, isEmpty);
      expect(find.byType(AccountDeletionScreen), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    });

    testWidgets(
        'late old profile load cannot restore private fields or avatar after replacement',
        (tester) async {
      final response = Completer<Map<String, dynamic>>();
      final api = SessionProfileApi(() => response.future)
        ..setAuthToken(accountToken('A'));
      addTearDown(api.dispose);
      await tester
          .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
      await tester.pump();
      api.setAuthToken(accountToken('B'));
      response.complete(privateProfile('A'));
      await tester.pumpAndSettle();
      expectExpired(tester);
      expect(api.reads, 1);
      expect(api.writes, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    });

    for (final failed in [false, true]) {
      testWidgets(
          'late ${failed ? 'failed' : 'successful'} old save cannot change replacement state',
          (tester) async {
        final response = Completer<Map<String, dynamic>>();
        final api = SessionProfileApi(() async => privateProfile('A'))
          ..setAuthToken(accountToken('A'));
        api.finishSave = () => response.future;
        addTearDown(api.dispose);
        await tester.pumpWidget(
            MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
        await tester.pumpAndSettle();
        final save = find.widgetWithText(ElevatedButton, saveLabel);
        await tester.ensureVisible(save);
        await tester.tap(save);
        await tester.pump();
        expect(api.writes.single['owner'], 'A');
        expect(
            tester
                .widgetList<TextField>(find.byType(TextField))
                .every((field) => field.enabled == false),
            isTrue);
        api.setAuthToken(accountToken('B'));
        if (failed) {
          response.completeError(Exception('A-private-server-diagnostic'));
        } else {
          response.complete({});
        }
        await tester.pumpAndSettle();
        expectExpired(tester);
        expect(find.text(successLabel), findsNothing);
        expect(api.writes.length, 1);
        expect(api.writes.where((write) => write['owner'] == 'B'), isEmpty);
        await tester.pumpWidget(const SizedBox.shrink());
      });
    }

    testWidgets(
        'replacement API cannot inherit the old form even without a session notification',
        (tester) async {
      final first = SessionProfileApi(() async => privateProfile('A'))
        ..setAuthToken(accountToken('A'));
      final second = SessionProfileApi(() async => privateProfile('B'))
        ..setAuthToken(accountToken('B'));
      addTearDown(first.dispose);
      addTearDown(second.dispose);
      const key = ValueKey('same-profile-route');
      await tester.pumpWidget(
          MaterialApp(home: ProfilePrivacyScreen(key: key, apiService: first)));
      await tester.pumpAndSettle();
      final staleSave = tester
          .widget<ElevatedButton>(
              find.widgetWithText(ElevatedButton, saveLabel))
          .onPressed!;
      await tester.pumpWidget(MaterialApp(
          home: ProfilePrivacyScreen(key: key, apiService: second)));
      staleSave();
      await tester.pumpAndSettle();
      expectExpired(tester);
      expect(first.writes, isEmpty);
      expect(second.writes, isEmpty);
      expect(second.reads, 0);
      await tester.pumpWidget(const SizedBox.shrink());
    });

    testWidgets(
        'signed-out opening exposes no form, profile read, photo or deletion action',
        (tester) async {
      final api = SessionProfileApi(() async => privateProfile('A'));
      addTearDown(api.dispose);
      await tester
          .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
      await tester.pumpAndSettle();
      expectExpired(tester);
      expect(api.reads, 0);
      expect(api.writes, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    });

    testWidgets(
        'profile failure hides raw diagnostics and cannot submit empty defaults',
        (tester) async {
      final api = SessionProfileApi(
          () async => throw Exception('A-private-server-diagnostic'))
        ..setAuthToken(accountToken('A'));
      addTearDown(api.dispose);
      await tester
          .pumpWidget(MaterialApp(home: ProfilePrivacyScreen(apiService: api)));
      await tester.pumpAndSettle();
      expect(find.textContaining('A-private-'), findsNothing);
      expect(find.byType(TextField), findsNothing);
      expect(find.text(saveLabel), findsNothing);
      expect(find.text('Try again'), findsOneWidget);
      expect(api.writes, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    });
  });
}
