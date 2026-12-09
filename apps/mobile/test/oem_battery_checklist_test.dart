import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:kashyap_mobile/screens/notification_inbox_screen.dart';
import 'package:kashyap_mobile/screens/oem_battery_checklist_screen.dart';
import 'package:kashyap_mobile/services/genealogy_api_service.dart';
import 'package:kashyap_mobile/services/oem_battery_service.dart';
import 'chat_outbox_test.dart' show MemoryChatOutboxStore;
import 'native_session_test.dart' show MemorySessionStore, jsonResponse;

void main() {
  const oemChannel = MethodChannel('kashyap/oem_battery');

  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(oemChannel, null);
  });

  GenealogyApiService mockInboxApi() => GenealogyApiService(
        sessionStore: MemorySessionStore(),
        chatOutboxStore: MemoryChatOutboxStore(),
        client: MockClient((request) async {
          if (request.url.path == '/notifications/preferences') {
            return jsonResponse({
              'inAppEnabled': true,
              'workflowEnabled': true,
              'chatEnabled': true,
              'familyEventsEnabled': true,
            });
          }
          if (request.url.path == '/notifications') {
            return jsonResponse({'items': [], 'nextCursor': null});
          }
          return jsonResponse({'message': 'Unexpected request'}, 404);
        }),
      )..setAuthToken('oem-test-token');

  Widget localizedApp(Widget home, {Locale locale = const Locale('en')}) =>
      MaterialApp(
        locale: locale,
        supportedLocales: const [Locale('en'), Locale('ne')],
        localizationsDelegates: GlobalMaterialLocalizations.delegates,
        home: home,
      );

  test('detectOemVendor maps supported manufacturers and generic fallback', () {
    expect(detectOemVendor(manufacturer: 'Xiaomi', brand: 'Redmi'),
        OemVendor.xiaomi);
    expect(detectOemVendor(manufacturer: 'Xiaomi', brand: 'POCO'),
        OemVendor.xiaomi);
    expect(
        detectOemVendor(manufacturer: 'OPPO', brand: 'OPPO'), OemVendor.oppo);
    expect(detectOemVendor(manufacturer: 'OPPO', brand: 'realme'),
        OemVendor.realme);
    expect(detectOemVendor(manufacturer: 'realme', brand: 'realme'),
        OemVendor.realme);
    expect(
        detectOemVendor(manufacturer: 'vivo', brand: 'vivo'), OemVendor.vivo);
    expect(
        detectOemVendor(manufacturer: 'vivo', brand: 'iQOO'), OemVendor.vivo);
    expect(detectOemVendor(manufacturer: 'samsung', brand: 'samsung'),
        OemVendor.samsung);
    expect(detectOemVendor(manufacturer: 'OnePlus', brand: 'OnePlus'),
        OemVendor.oneplus);
    expect(detectOemVendor(manufacturer: 'HUAWEI', brand: 'HONOR'),
        OemVendor.huawei);
    expect(detectOemVendor(manufacturer: 'Google', brand: 'Pixel'),
        OemVendor.generic);
    expect(detectOemVendor(manufacturer: '', brand: ''), OemVendor.generic);
    expect(detectOemVendor(), OemVendor.generic);

    for (final vendor in OemVendor.values) {
      final guide = guideForOemVendor(vendor);
      expect(guide.steps, isNotEmpty);
      expect(guide.vendorLabelEn, isNotEmpty);
      expect(guide.vendorLabelNe, isNotEmpty);
      expect(
        guide.supportsAutostartLink,
        vendor != OemVendor.samsung && vendor != OemVendor.generic,
      );
    }
  });

  testWidgets(
      'checklist renders only detected Xiaomi/Redmi steps and bilingual Nepali copy',
      (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(oemChannel, (call) async {
      if (call.method == 'getDeviceBrand') {
        return {'manufacturer': 'Xiaomi', 'brand': 'Redmi'};
      }
      return true;
    });

    await tester.pumpWidget(localizedApp(
      OemBatteryChecklistScreen(service: OemBatteryService()),
      locale: const Locale('ne'),
    ));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('oem-vendor-xiaomi')), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-vendor-samsung')), findsNothing);
    expect(find.byKey(const ValueKey('oem-vendor-generic')), findsNothing);
    expect(find.byKey(const ValueKey('oem-open-battery')), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-open-autostart')), findsOneWidget);
    expect(find.textContaining('शाओमी / रेडमी'), findsOneWidget);
  });

  testWidgets(
      'Samsung hides autostart link and unknown manufacturer uses generic fallback',
      (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(oemChannel, (call) async {
      if (call.method == 'getDeviceBrand') {
        return {'manufacturer': 'samsung', 'brand': 'samsung'};
      }
      return true;
    });

    await tester.pumpWidget(localizedApp(
      OemBatteryChecklistScreen(service: OemBatteryService()),
    ));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('oem-vendor-samsung')), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-open-battery')), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-open-autostart')), findsNothing);

    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(oemChannel, (call) async {
      if (call.method == 'getDeviceBrand') {
        throw PlatformException(code: 'UNAVAILABLE');
      }
      return true;
    });

    await tester.pumpWidget(localizedApp(
      OemBatteryChecklistScreen(service: OemBatteryService()),
    ));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('oem-vendor-generic')), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-open-battery')), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-open-autostart')), findsNothing);
  });

  testWidgets(
      'deep links fall back to app settings and then to a neutral message',
      (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    final calls = <String>[];
    var appSettingsResult = true;
    var throwOnPrimary = true;

    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(oemChannel, (call) async {
      calls.add(call.method);
      if (call.method == 'getDeviceBrand') {
        return {'manufacturer': 'Oppo', 'brand': 'Oppo'};
      }
      if (call.method == 'openBatterySettings' ||
          call.method == 'openAutostartSettings') {
        if (throwOnPrimary) {
          throw PlatformException(code: 'NO_ACTIVITY');
        }
        return false;
      }
      if (call.method == 'openAppSettings') {
        return appSettingsResult;
      }
      return false;
    });

    await tester.pumpWidget(localizedApp(
      OemBatteryChecklistScreen(service: OemBatteryService()),
    ));
    await tester.pumpAndSettle();

    // 1. Primary throws -> falls back to app settings and succeeds.
    final batteryButton = find.byKey(const ValueKey('oem-open-battery'));
    await tester.ensureVisible(batteryButton);
    await tester.tap(batteryButton);
    await tester.pumpAndSettle();
    expect(calls, ['getDeviceBrand', 'openBatterySettings', 'openAppSettings']);
    expect(find.byKey(const ValueKey('oem-settings-status')), findsOneWidget);
    expect(find.textContaining('app settings'), findsOneWidget);

    // 2. Autostart returns false and app settings also fails -> neutral message.
    calls.clear();
    throwOnPrimary = false;
    appSettingsResult = false;
    final autostartButton = find.byKey(const ValueKey('oem-open-autostart'));
    await tester.ensureVisible(autostartButton);
    await tester.tap(autostartButton);
    await tester.pumpAndSettle();
    expect(calls, ['openAutostartSettings', 'openAppSettings']);
    expect(find.byKey(const ValueKey('oem-settings-status')), findsOneWidget);
    expect(
      find.textContaining('Could not open this setting automatically'),
      findsOneWidget,
    );
  });

  testWidgets(
      'Android shows checklist once after first successful push grant and keeps settings link',
      (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(oemChannel, (call) async {
      if (call.method == 'getDeviceBrand') {
        return {'manufacturer': 'Vivo', 'brand': 'Vivo'};
      }
      return true;
    });

    var shown = false;
    var allowGrant = false;
    final service = OemBatteryService(
      hasShown: () async => shown,
      markShown: () async => shown = true,
    );
    final api = mockInboxApi();
    addTearDown(api.dispose);

    await tester.pumpWidget(localizedApp(
      NotificationInboxScreen(
        apiService: api,
        oemBatteryService: service,
        onEnablePush: () async => allowGrant,
      ),
    ));
    await tester.pumpAndSettle();

    expect(
        find.byKey(const ValueKey('oem-battery-checklist-tile')), findsOneWidget);

    // Denied grant does not show checklist or mark it shown.
    await tester.tap(find.text('उपकरण सूचना खोल्नुहोस् (Enable)'));
    await tester.pumpAndSettle();
    expect(find.byType(OemBatteryChecklistScreen), findsNothing);
    expect(shown, isFalse);

    // First successful grant opens checklist automatically once.
    allowGrant = true;
    await tester.tap(find.text('उपकरण सूचना खोल्नुहोस् (Enable)'));
    await tester.pumpAndSettle();
    expect(find.byType(OemBatteryChecklistScreen), findsOneWidget);
    expect(find.byKey(const ValueKey('oem-vendor-vivo')), findsOneWidget);
    expect(shown, isTrue);

    final doneButton = find.byKey(const ValueKey('oem-checklist-done'));
    await tester.ensureVisible(doneButton);
    await tester.tap(doneButton);
    await tester.pumpAndSettle();
    expect(find.byType(OemBatteryChecklistScreen), findsNothing);

    // Second successful grant does NOT auto-open checklist again.
    await tester.tap(find.text('उपकरण सूचना खोल्नुहोस् (Enable)'));
    await tester.pumpAndSettle();
    expect(find.byType(OemBatteryChecklistScreen), findsNothing);

    // Still reachable manually from notification settings tile.
    await tester.tap(find.byKey(const ValueKey('oem-battery-checklist-tile')));
    await tester.pumpAndSettle();
    expect(find.byType(OemBatteryChecklistScreen), findsOneWidget);
  });

  testWidgets('iOS never shows checklist entry or opens it after push grant',
      (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    var shown = false;
    final service = OemBatteryService(
      hasShown: () async => shown,
      markShown: () async => shown = true,
    );
    final api = mockInboxApi();
    addTearDown(api.dispose);

    await tester.pumpWidget(localizedApp(
      NotificationInboxScreen(
        apiService: api,
        oemBatteryService: service,
        onEnablePush: () async => true,
      ),
    ));
    await tester.pumpAndSettle();

    expect(
        find.byKey(const ValueKey('oem-battery-checklist-tile')), findsNothing);
    await tester.tap(find.text('उपकरण सूचना खोल्नुहोस् (Enable)'));
    await tester.pumpAndSettle();

    expect(find.byType(OemBatteryChecklistScreen), findsNothing);
    expect(shown, isFalse);
  });
}
