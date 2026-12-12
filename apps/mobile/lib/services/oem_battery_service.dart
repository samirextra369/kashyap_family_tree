import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

enum OemVendor {
  xiaomi,
  oppo,
  vivo,
  realme,
  samsung,
  oneplus,
  huawei,
  generic,
}

class OemChecklistStep {
  final String titleNe;
  final String titleEn;
  final String bodyNe;
  final String bodyEn;

  const OemChecklistStep({
    required this.titleNe,
    required this.titleEn,
    required this.bodyNe,
    required this.bodyEn,
  });
}

class OemBatteryGuide {
  final OemVendor vendor;
  final String vendorLabelNe;
  final String vendorLabelEn;
  final bool supportsAutostartLink;
  final List<OemChecklistStep> steps;

  const OemBatteryGuide({
    required this.vendor,
    required this.vendorLabelNe,
    required this.vendorLabelEn,
    required this.supportsAutostartLink,
    required this.steps,
  });
}

OemVendor detectOemVendor({String? manufacturer, String? brand}) {
  final token = '${manufacturer ?? ''} ${brand ?? ''}'.toLowerCase();
  if (token.trim().isEmpty) return OemVendor.generic;
  if (token.contains('xiaomi') ||
      token.contains('redmi') ||
      token.contains('poco')) {
    return OemVendor.xiaomi;
  }
  // Check Realme and OnePlus before Oppo because some sub-brands share Oplus/Oppo builds.
  if (token.contains('realme')) return OemVendor.realme;
  if (token.contains('oneplus')) return OemVendor.oneplus;
  if (token.contains('oppo')) return OemVendor.oppo;
  if (token.contains('vivo') || token.contains('iqoo')) return OemVendor.vivo;
  if (token.contains('samsung')) return OemVendor.samsung;
  if (token.contains('huawei') || token.contains('honor')) {
    return OemVendor.huawei;
  }
  return OemVendor.generic;
}

OemBatteryGuide guideForOemVendor(OemVendor vendor) {
  switch (vendor) {
    case OemVendor.xiaomi:
      return const OemBatteryGuide(
        vendor: OemVendor.xiaomi,
        vendorLabelNe: 'शाओमी / रेडमी (Xiaomi / Redmi)',
        vendorLabelEn: 'Xiaomi / Redmi',
        supportsAutostartLink: true,
        steps: [
          OemChecklistStep(
            titleNe: '१. स्वतः सुरुवात (Autostart) खोल्नुहोस्',
            titleEn: '1. Turn on Autostart',
            bodyNe:
                'अटोस्टार्ट सेटिङमा गएर नेपाली वंशावलीको लागि पृष्ठभूमि सुरुवात अनुमति सक्रिय गर्नुहोस्।',
            bodyEn:
                'Open Autostart settings and allow Nepali Bansawali to start in the background.',
          ),
          OemChecklistStep(
            titleNe: '२. ब्याट्री बचत प्रतिबन्ध हटाउनुहोस्',
            titleEn: '2. Set battery saver to No restrictions',
            bodyNe:
                'ब्याट्री बचत (Battery saver) विकल्पमा "No restrictions" वा प्रतिबन्धरहित छान्नुहोस् ताकि बिहानको रिमाइन्डर नरोकियोस्।',
            bodyEn:
                'Choose "No restrictions" in Battery saver so overnight and morning reminders are not stopped.',
          ),
        ],
      );
    case OemVendor.oppo:
      return const OemBatteryGuide(
        vendor: OemVendor.oppo,
        vendorLabelEn: 'Oppo',
        vendorLabelNe: 'ओप्पो (Oppo)',
        supportsAutostartLink: true,
        steps: [
          OemChecklistStep(
            titleNe: '१. स्वतः सुरुवात (Auto-launch) अनुमति दिनुहोस्',
            titleEn: '1. Allow Auto-launch',
            bodyNe:
                'अटोस्टार्ट / एप व्यवस्थापनमा नेपाली वंशावलीलाई पृष्ठभूमिमा सुरु हुन अनुमति दिनुहोस्।',
            bodyEn:
                'Allow Nepali Bansawali to auto-launch in the background so pushes arrive when the app is closed.',
          ),
          OemChecklistStep(
            titleNe: '२. पृष्ठभूमि ब्याट्री गतिविधि खोल्नुहोस्',
            titleEn: '2. Allow background battery activity',
            bodyNe:
                'ब्याट्री सेटिङमा "Allow background activity" वा "Don’t optimize" छान्नुहोस्।',
            bodyEn:
                'Select "Allow background activity" or "Don’t optimize" in Battery settings.',
          ),
        ],
      );
    case OemVendor.vivo:
      return const OemBatteryGuide(
        vendor: OemVendor.vivo,
        vendorLabelNe: 'भिभो (Vivo)',
        vendorLabelEn: 'Vivo',
        supportsAutostartLink: true,
        steps: [
          OemChecklistStep(
            titleNe: '१. अटोस्टार्ट (Autostart) सक्रिय गर्नुहोस्',
            titleEn: '1. Enable Autostart',
            bodyNe:
                'पृष्ठभूमि सुरुवात अनुमतिमा नेपाली वंशावलीको स्विच अन गर्नुहोस्।',
            bodyEn:
                'Turn on Autostart / background startup permission for Nepali Bansawali.',
          ),
          OemChecklistStep(
            titleNe: '२. उच्च पृष्ठभूमि शक्ति प्रयोग अनुमति दिनुहोस्',
            titleEn: '2. Allow high background power usage',
            bodyNe:
                'ब्याट्री सेटिङमा "Allow high background power consumption" वा "Unrestricted" छान्नुहोस्।',
            bodyEn:
                'Set background power usage to "Allow high background power consumption" or "Unrestricted".',
          ),
        ],
      );
    case OemVendor.realme:
      return const OemBatteryGuide(
        vendor: OemVendor.realme,
        vendorLabelNe: 'रियलमी (Realme)',
        vendorLabelEn: 'Realme',
        supportsAutostartLink: true,
        steps: [
          OemChecklistStep(
            titleNe: '१. स्वतः सुरुवात (Auto-launch) अन गर्नुहोस्',
            titleEn: '1. Allow Auto-launch',
            bodyNe:
                'एप व्यवस्थापन / अटोस्टार्ट सेटिङबाट नेपाली वंशावलीलाई पृष्ठभूमिमा चल्न दिनुहोस्।',
            bodyEn:
                'Enable Auto-launch in App management so reminders are not frozen.',
          ),
          OemChecklistStep(
            titleNe: '२. ब्याट्री अप्टिमाइजेसन बन्द गर्नुहोस्',
            titleEn: '2. Allow background activity',
            bodyNe:
                'ब्याट्री प्रयोग सेटिङमा "Allow background activity" वा "Don’t optimize" छान्नुहोस्।',
            bodyEn:
                'Choose "Allow background activity" or "Don’t optimize" in battery usage settings.',
          ),
        ],
      );
    case OemVendor.samsung:
      return const OemBatteryGuide(
        vendor: OemVendor.samsung,
        vendorLabelNe: 'सामसुङ (Samsung)',
        vendorLabelEn: 'Samsung',
        supportsAutostartLink: false,
        steps: [
          OemChecklistStep(
            titleNe: '१. ब्याट्री सेटिङ "Unrestricted" राख्नुहोस्',
            titleEn: '1. Set Battery to Unrestricted',
            bodyNe:
                'एप जानकारी → ब्याट्री (App info → Battery) मा गएर "Unrestricted" छान्नुहोस्।',
            bodyEn:
                'Go to App info → Battery and choose "Unrestricted" so background reminders run on schedule.',
          ),
          OemChecklistStep(
            titleNe: '२. "Sleeping apps" सूचीबाट बाहिर राख्नुहोस्',
            titleEn: '2. Keep out of Sleeping apps',
            bodyNe:
                'Device care → Battery → Background usage limits मा नेपाली वंशावलीलाई "Never auto sleeping apps" मा राख्नुहोस्।',
            bodyEn:
                'In Device care → Battery → Background usage limits, ensure Nepali Bansawali is not in Sleeping or Deep sleeping apps.',
          ),
        ],
      );
    case OemVendor.oneplus:
      return const OemBatteryGuide(
        vendor: OemVendor.oneplus,
        vendorLabelNe: 'वनप्लस (OnePlus)',
        vendorLabelEn: 'OnePlus',
        supportsAutostartLink: true,
        steps: [
          OemChecklistStep(
            titleNe: '१. अटो-लन्च (Auto-launch) अनुमति दिनुहोस्',
            titleEn: '1. Allow Auto-launch',
            bodyNe:
                'यदि तपाईंको OxygenOS संस्करणमा अटो-लन्च विकल्प छ भने नेपाली वंशावलीका लागि सक्रिय गर्नुहोस्।',
            bodyEn:
                'If your OxygenOS version shows Auto-launch, enable it for Nepali Bansawali.',
          ),
          OemChecklistStep(
            titleNe: '२. ब्याट्री अप्टिमाइजेसन "Don’t optimize" छान्नुहोस्',
            titleEn: '2. Turn off battery optimization',
            bodyNe:
                'ब्याट्री सेटिङमा "Don’t optimize" वा "Allow background activity" छान्नुहोस्।',
            bodyEn:
                'Choose "Don’t optimize" or "Allow background activity" in battery settings.',
          ),
        ],
      );
    case OemVendor.huawei:
      return const OemBatteryGuide(
        vendor: OemVendor.huawei,
        vendorLabelNe: 'हुवावे (Huawei)',
        vendorLabelEn: 'Huawei',
        supportsAutostartLink: true,
        steps: [
          OemChecklistStep(
            titleNe: '१. एप सुरुवात (App launch) म्यानुअल बनाउनुहोस्',
            titleEn: '1. Set App launch to Manage manually',
            bodyNe:
                'App launch मा "Manage automatically" बन्द गरी Auto-launch, Secondary launch र Run in background तीनै अन गर्नुहोस्।',
            bodyEn:
                'Switch App launch from "Manage automatically" to "Manage manually" and keep Auto-launch, Secondary launch, and Run in background enabled.',
          ),
          OemChecklistStep(
            titleNe: '२. ब्याट्री अप्टिमाइजेसनबाट छुट दिनुहोस्',
            titleEn: '2. Ignore battery optimizations',
            bodyNe:
                'ब्याट्री अप्टिमाइजेसन सेटिङमा नेपाली वंशावलीलाई पृष्ठभूमिमा चल्न अनुमति दिनुहोस्।',
            bodyEn:
                'Allow Nepali Bansawali to ignore battery optimizations so reminders are delivered.',
          ),
        ],
      );
    case OemVendor.generic:
      return const OemBatteryGuide(
        vendor: OemVendor.generic,
        vendorLabelNe: 'एन्ड्रोइड उपकरण (Android device)',
        vendorLabelEn: 'Android device',
        supportsAutostartLink: false,
        steps: [
          OemChecklistStep(
            titleNe: '१. ब्याट्री अप्टिमाइजेसन प्रतिबन्ध हटाउनुहोस्',
            titleEn: '1. Exclude from battery optimization',
            bodyNe:
                'ब्याट्री सेटिङमा नेपाली वंशावलीका लागि "Unrestricted" वा "Don’t optimize" छान्नुहोस्।',
            bodyEn:
                'Set Nepali Bansawali to "Unrestricted" or "Don’t optimize" in battery settings.',
          ),
          OemChecklistStep(
            titleNe: '२. पृष्ठभूमि डेटा र सूचना सक्रिय राख्नुहोस्',
            titleEn: '2. Keep background activity enabled',
            bodyNe:
                'एप जानकारीमा सूचना र पृष्ठभूमि डेटा अनुमति सक्रिय छ भनी जाँच गर्नुहोस्।',
            bodyEn:
                'Confirm notifications and background data remain allowed in App info.',
          ),
        ],
      );
  }
}

class OemBatteryService {
  static const MethodChannel _defaultChannel =
      MethodChannel('kashyap/oem_battery');
  static const String _shownPrefKey = 'oem_battery_checklist_shown_v1';

  final MethodChannel channel;
  final Future<bool> Function()? _hasShownOverride;
  final Future<void> Function()? _markShownOverride;
  bool _sessionShown = false;

  OemBatteryService({
    MethodChannel? channel,
    Future<bool> Function()? hasShown,
    Future<void> Function()? markShown,
  })  : channel = channel ?? _defaultChannel,
        _hasShownOverride = hasShown,
        _markShownOverride = markShown;

  Future<OemVendor> detectVendor() async {
    if (defaultTargetPlatform != TargetPlatform.android) {
      return OemVendor.generic;
    }
    try {
      final raw = await channel.invokeMethod<dynamic>('getDeviceBrand');
      if (raw is Map) {
        return detectOemVendor(
          manufacturer: raw['manufacturer']?.toString(),
          brand: raw['brand']?.toString(),
        );
      }
      if (raw is String) {
        return detectOemVendor(manufacturer: raw);
      }
    } catch (_) {
      // Fall back to generic Android guidance if device metadata is unavailable.
    }
    return OemVendor.generic;
  }

  Future<bool> openBatterySettings() async {
    final opened = await channel.invokeMethod<bool>('openBatterySettings');
    return opened == true;
  }

  Future<bool> openAutostartSettings() async {
    final opened = await channel.invokeMethod<bool>('openAutostartSettings');
    return opened == true;
  }

  Future<bool> openAppSettings() async {
    final opened = await channel.invokeMethod<bool>('openAppSettings');
    return opened == true;
  }

  Future<bool> hasShownChecklist() async {
    if (_sessionShown) return true;
    final hasShownOverride = _hasShownOverride;
    if (hasShownOverride != null) {
      final shown = await hasShownOverride();
      if (shown) _sessionShown = true;
      return shown;
    }
    try {
      final shown = await SharedPreferencesAsync().getBool(_shownPrefKey);
      if (shown == true) {
        _sessionShown = true;
        return true;
      }
      return false;
    } catch (_) {
      return _sessionShown;
    }
  }

  Future<void> markChecklistShown() async {
    _sessionShown = true;
    final markShownOverride = _markShownOverride;
    if (markShownOverride != null) {
      await markShownOverride();
      return;
    }
    try {
      await SharedPreferencesAsync().setBool(_shownPrefKey, true);
    } catch (_) {
      // Keep the in-memory flag when platform preferences are unavailable.
    }
  }
}
