import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import '../localization/launch_copy.dart';
import '../services/oem_battery_service.dart';
import '../widgets/heritage.dart';

class OemBatteryChecklistScreen extends StatefulWidget {
  final OemBatteryService? service;

  const OemBatteryChecklistScreen({super.key, this.service});

  @override
  State<OemBatteryChecklistScreen> createState() =>
      _OemBatteryChecklistScreenState();
}

class _OemBatteryChecklistScreenState extends State<OemBatteryChecklistScreen> {
  late final OemBatteryService _service =
      widget.service ?? OemBatteryService();
  OemVendor? _vendor;
  bool _openingSettings = false;
  String? _settingsStatus;

  @override
  void initState() {
    super.initState();
    _detectVendor();
  }

  Future<void> _detectVendor() async {
    final vendor = await _service.detectVendor();
    if (mounted) {
      setState(() => _vendor = vendor);
    }
  }

  Future<void> _openDeepLink(Future<bool> Function() openPrimary) async {
    if (_openingSettings) return;
    setState(() {
      _openingSettings = true;
      _settingsStatus = null;
    });
    try {
      try {
        if (await openPrimary()) return;
      } catch (_) {
        // Fall back to the app's settings page.
      }
      try {
        if (await _service.openAppSettings()) {
          if (mounted) {
            setState(() => _settingsStatus = context.launchText(
                  ne: 'विशेष सेटिङ पृष्ठ उपलब्ध नभएकाले अनुप्रयोग सेटिङ खोलियो।',
                  en: 'Opened app settings because the direct setting page was unavailable.',
                ));
          }
          return;
        }
      } catch (_) {
        // Fall back to a neutral message.
      }
      if (mounted) {
        setState(() => _settingsStatus = context.launchText(
              ne: 'यो सेटिङ स्वतः खोल्न सकिएन। कृपया फोनको Settings → Apps बाट पृष्ठभूमि गतिविधि र ब्याट्री अनुमति जाँच गर्नुहोस्।',
              en: 'Could not open this setting automatically. Please check background activity and battery settings in your phone’s Settings app.',
            ));
      }
    } finally {
      if (mounted) {
        setState(() => _openingSettings = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final copy = context.launchText;
    if (defaultTargetPlatform != TargetPlatform.android) {
      return Scaffold(
        appBar: AppBar(
          title: Text(copy(
            ne: 'पृष्ठभूमि सूचना जाँचसूची',
            en: 'Background delivery checklist',
          )),
        ),
        body: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(copy(
                ne: 'यो पृष्ठभूमि ब्याट्री जाँचसूची एन्ड्रोइड उपकरणका लागि मात्र हो।',
                en: 'This background battery checklist applies to Android devices only.',
              )),
              const SizedBox(height: 16),
              FilledButton(
                key: const ValueKey('oem-checklist-done'),
                onPressed: () => Navigator.of(context).pop(),
                child: Text(copy(ne: 'बन्द गर्नुहोस्', en: 'Done')),
              ),
            ],
          ),
        ),
      );
    }

    final vendor = _vendor;
    final guide = vendor == null ? null : guideForOemVendor(vendor);

    return Scaffold(
      appBar: AppBar(
        title: Text(copy(
          ne: 'पृष्ठभूमि सूचना जाँचसूची',
          en: 'Background delivery checklist',
        )),
      ),
      body: guide == null
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              padding: const EdgeInsets.all(16),
              children: [
                Card(
                  child: HeritagePaper(
                    child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            copy(
                              ne: 'रिमाइन्डर समयमै आउन किन यो आवश्यक छ?',
                              en: 'Why reminders need background activity',
                            ),
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                          const SizedBox(height: 8),
                          Text(copy(
                            ne: 'धेरै एन्ड्रोइड फोनका ब्याट्री प्रबन्धकहरूले एप बन्द हुँदा सूचना रोक्छन्। बिहानको रिमाइन्डर र परिवारका सूचनाहरू समयमै आउन तलका सेटिङहरू जाँच गर्नुहोस्।',
                            en: 'Many Android battery managers stop apps when they are closed. Check the settings below so reminders and family announcements arrive on time.',
                          )),
                        ],
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                Card(
                  key: ValueKey('oem-vendor-${guide.vendor.name}'),
                  child: Padding(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          copy(
                            ne: guide.vendorLabelNe,
                            en: guide.vendorLabelEn,
                          ),
                          style: Theme.of(context).textTheme.titleMedium,
                        ),
                        const SizedBox(height: 12),
                        for (final step in guide.steps) ...[
                          Text(
                            copy(ne: step.titleNe, en: step.titleEn),
                            style: const TextStyle(fontWeight: FontWeight.w600),
                          ),
                          const SizedBox(height: 4),
                          Text(copy(ne: step.bodyNe, en: step.bodyEn)),
                          const SizedBox(height: 12),
                        ],
                        Wrap(
                          spacing: 8,
                          runSpacing: 8,
                          children: [
                            OutlinedButton.icon(
                              key: const ValueKey('oem-open-battery'),
                              onPressed: _openingSettings
                                  ? null
                                  : () => _openDeepLink(
                                      _service.openBatterySettings),
                              icon: const Icon(Icons.battery_saver_outlined),
                              label: Text(copy(
                                ne: 'ब्याट्री सेटिङ खोल्नुहोस्',
                                en: 'Open battery settings',
                              )),
                            ),
                            if (guide.supportsAutostartLink)
                              OutlinedButton.icon(
                                key: const ValueKey('oem-open-autostart'),
                                onPressed: _openingSettings
                                    ? null
                                    : () => _openDeepLink(
                                        _service.openAutostartSettings),
                                icon: const Icon(Icons.play_circle_outline),
                                label: Text(copy(
                                  ne: 'अटोस्टार्ट सेटिङ खोल्नुहोस्',
                                  en: 'Open autostart settings',
                                )),
                              ),
                          ],
                        ),
                        if (_settingsStatus != null) ...[
                          const SizedBox(height: 12),
                          Text(
                            _settingsStatus!,
                            key: const ValueKey('oem-settings-status'),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                FilledButton(
                  key: const ValueKey('oem-checklist-done'),
                  onPressed: () => Navigator.of(context).pop(),
                  child: Text(copy(ne: 'ठिक छ (बन्द गर्नुहोस्)', en: 'Done')),
                ),
              ],
            ),
    );
  }
}
