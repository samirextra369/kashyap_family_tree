import 'package:flutter/material.dart';
import '../localization/launch_copy.dart';
import '../services/genealogy_api_service.dart';
import '../services/calendar_time.dart';
import '../widgets/heritage.dart';
import 'calendar_session_guard.dart';
import 'chat_screen.dart';

class CalendarEventDetailScreen extends StatefulWidget {
  final GenealogyApiService api;
  final String eventId;
  final Future<void> Function(Map<String, dynamic>)? onEdit, onCancel;
  const CalendarEventDetailScreen(
      {super.key,
      required this.api,
      required this.eventId,
      this.onEdit,
      this.onCancel});
  @override
  State<CalendarEventDetailScreen> createState() =>
      _CalendarEventDetailScreenState();
}

class _CalendarEventDetailScreenState extends State<CalendarEventDetailScreen>
    with CalendarSessionGuard<CalendarEventDetailScreen> {
  @override
  GenealogyApiService get calendarApi => widget.api;
  Map<String, dynamic>? _event;
  List<Map<String, dynamic>>? _history;
  bool _busy = false, _historyFailed = false;
  String? _error;
  int _epoch = 0;
  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void clearCalendarSession() {
    _epoch++;
    _event = null;
    _history = null;
    _error = calendarSessionChanged;
    _busy = false;
  }

  Future<void> _load() async {
    if (!checkCalendarSession()) return;
    final epoch = ++_epoch;
    setState(() {
      _busy = true;
      _event = null;
      _history = null;
      _error = null;
      _historyFailed = false;
    });
    try {
      final event = await widget.api.getCalendarEvent(widget.eventId);
      if (!checkCalendarSession() || epoch != _epoch) return;
      setState(() => _event = event);
      if (event['canManage'] == true) {
        try {
          final rows = await widget.api.getCalendarEventHistory(widget.eventId);
          if (checkCalendarSession() && epoch == _epoch) {
            setState(() => _history = rows);
          }
        } catch (_) {
          if (checkCalendarSession() && epoch == _epoch) {
            setState(() => _historyFailed = true);
          }
        }
      }
    } catch (_) {
      if (checkCalendarSession() && epoch == _epoch) {
        setState(() => _error =
            'कार्यक्रम उपलब्ध छैन वा हेर्ने अनुमति छैन। (Event unavailable or access denied.)');
      }
    } finally {
      if (checkCalendarSession() && epoch == _epoch) {
        setState(() => _busy = false);
      }
    }
  }

  Future<void> _rsvp(String response) async {
    if (_busy || !checkCalendarSession()) return;
    setState(() => _busy = true);
    try {
      await widget.api.rsvpEvent(widget.eventId, response);
      if (checkCalendarSession()) await _load();
    } catch (_) {
      if (checkCalendarSession()) {
        setState(() {
          _error =
              'उपस्थिति सुरक्षित भएन। फेरि लोड गर्नुहोस्। (RSVP not confirmed. Reload before retrying.)';
          _busy = false;
        });
      }
    }
  }

  Future<void> _manage(
      Future<void> Function(Map<String, dynamic>) action) async {
    if (_busy || _event == null || !checkCalendarSession()) return;
    setState(() => _busy = true);
    try { await action(_event!); if (checkCalendarSession()) await _load(); }
    catch (_) { if (checkCalendarSession()) setState(() { _busy=false; _error='कार्य पुष्टि भएन। पुनः लोड गर्नुहोस्। (Action unconfirmed. Reload.)'; }); }
  }

  Future<void> _messageOrganizer() async {
    final userId = widget.api.chatAccountId;
    if (_busy || userId == null || !checkCalendarSession()) return;
    setState(() { _busy = true; _error = null; });
    try {
      final conversation = await widget.api.requestJson(
        '/chat/event-organizers/${Uri.encodeComponent(widget.eventId)}', method: 'POST',
        boundAccountId: userId,
      );
      if (!mounted || !checkCalendarSession()) return;
      if (conversation is! Map || conversation['id'] is! String ||
          conversation['type'] != 'DIRECT' || conversation['isParticipant'] != true) {
        throw const FormatException('Organizer conversation unavailable');
      }
      await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ChatConversationScreen(
        api: widget.api, conversation: conversation, userId: userId,
      )));
      if (checkCalendarSession()) await _load();
    } catch (_) {
      if (checkCalendarSession()) {
        setState(() => _error = 'आयोजकसँग कुराकानी उपलब्ध छैन। (Organizer conversation unavailable.)');
      }
    } finally {
      if (checkCalendarSession()) setState(() => _busy = false);
    }
  }

  String _eventGroupErrorMessage(BuildContext context, int? statusCode) {
    return switch (statusCode) {
      403 => context.launchText(
          ne: 'यो कार्यक्रमका लागि समूह बनाउने अनुमति छैन।',
          en: 'You are not allowed to create a group for this event.',
        ),
      404 => context.launchText(
          ne: 'यो कार्यक्रमको समूह उपलब्ध छैन।',
          en: 'Event group is unavailable for this event.',
        ),
      409 => context.launchText(
          ne: 'यो कार्यक्रमको हालको अवस्थामा समूह बनाउन सकिँदैन।',
          en: 'Event group cannot be created in the current state.',
        ),
      _ => context.launchText(
          ne: 'कार्यक्रम समूह खोल्न सकिएन। पुनः प्रयास गर्नुहोस्।',
          en: 'Could not open event group. Please try again.',
        ),
    };
  }

  Future<void> _createEventGroup() async {
    final userId = widget.api.chatAccountId;
    if (_busy || userId == null || !checkCalendarSession()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final conversation = await widget.api.requestJson(
        '/chat/event-groups/${Uri.encodeComponent(widget.eventId)}',
        method: 'POST',
        boundAccountId: userId,
      );
      if (!mounted || !checkCalendarSession()) return;
      if (conversation is! Map ||
          conversation['id'] is! String ||
          conversation['title'] is! String ||
          conversation['type'] == 'DIRECT') {
        throw const FormatException('Event group unavailable');
      }
      final resolved = Map<String, dynamic>.from(conversation);
      if (resolved['isParticipant'] != true) {
        await widget.api.requestJson(
          '/chat/conversations/${Uri.encodeComponent(resolved['id'] as String)}/join',
          method: 'POST',
          boundAccountId: userId,
        );
        if (!mounted || !checkCalendarSession()) return;
        resolved['isParticipant'] = true;
      }
      await Navigator.of(context).push(MaterialPageRoute(
        builder: (_) => ChatConversationScreen(
          api: widget.api,
          conversation: resolved,
          userId: userId,
        ),
      ));
      if (checkCalendarSession()) await _load();
    } on ApiRequestException catch (error) {
      if (mounted && checkCalendarSession()) {
        setState(
            () => _error = _eventGroupErrorMessage(context, error.statusCode));
      }
    } catch (_) {
      if (mounted && checkCalendarSession()) {
        setState(() => _error = _eventGroupErrorMessage(context, null));
      }
    } finally {
      if (checkCalendarSession()) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final event = _event;
    return Scaffold(
        appBar: AppBar(
            title: const Text('कार्यक्रम विवरण (Event details)'),
            actions: [
              IconButton(
                  tooltip: 'Reload event',
                  onPressed: _busy || !calendarSessionCurrent ? null : _load,
                  icon: const Icon(Icons.refresh)),
            ]),
        body: !calendarSessionCurrent
            ? const Center(child: Text(calendarSessionChanged))
            : ListView(padding: const EdgeInsets.all(20), children: [
                if (_busy) const LinearProgressIndicator(),
                if (_error != null)
                  HeritageEmpty(
                      icon: Icons.event_busy_outlined,
                      message: _error!,
                      action: TextButton(
                          onPressed: _busy ? null : _load,
                          child: const Text('Retry'))),
                if (event != null) ...[
                  HeritageHeading(event['title'] as String,
                      icon: Icons.event_outlined),
                  if (event['canMessageOrganizer'] == true && widget.api.chatAccountId != null)
                    OutlinedButton.icon(onPressed: _busy ? null : _messageOrganizer,
                      icon: const Icon(Icons.chat_outlined),
                      label: const Text('आयोजकलाई सन्देश · Message organizer')),
                  Card(
                      child: Padding(
                          padding: const EdgeInsets.all(18),
                          child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(event['lifecycleState'] == 'CANCELLED'
                                    ? 'रद्द भएको (Cancelled)'
                                    : 'सक्रिय (Active)'),
                                const SizedBox(height: 12),
                                if (event['startsAt'] is String)
                                  Text(formatNepalInstant(
                                      event['startsAt'] as String)),
                                if (event['startsAt'] is String &&
                                    event['isAllDay'] != true &&
                                    event['deviceLocal'] is Map &&
                                    event['deviceLocal']['label'] is String &&
                                    (event['deviceLocal']['label'] as String)
                                        .trim()
                                        .isNotEmpty)
                                  Padding(
                                    padding: const EdgeInsets.only(top: 4),
                                    child: Text(
                                      (event['deviceLocal']['label'] as String)
                                          .trim(),
                                      key: const ValueKey(
                                          'detail-device-local-time'),
                                    ),
                                  ),
                                if (event['solarDate'] is String)
                                  Text(
                                      'विक्रम संवत् (BS): ${event['solarDate']}'),
                                if (event['startsAt'] == null &&
                                    event['solarDate'] == null)
                                  const Text(
                                      'तिथिमा आधारित · मिति रूपान्तरण उपलब्ध छैन (Tithi-based; date conversion unavailable)'),
                                if (event['description'] is String &&
                                    event['description'].isNotEmpty)
                                  Padding(
                                      padding: const EdgeInsets.only(top: 12),
                                      child:
                                          Text(event['description'] as String)),
                                if (event['location'] is String &&
                                    event['location'].isNotEmpty)
                                  Padding(
                                      padding: const EdgeInsets.only(top: 12),
                                      child: Text(
                                          'स्थान (Venue): ${event['location']}')),
                                if (event['rsvpCounts'] is Map)
                                  Text(
                                      'उपस्थिति (Attendance): ${event['rsvpCounts']['going']} Going · ${event['rsvpCounts']['maybe']} Maybe · ${event['rsvpCounts']['declined']} Declined'
                                      '${event['rsvpCounts']['awaiting'] is int ? ' · ${event['rsvpCounts']['awaiting']} awaiting reply' : ''}'),
                              ]))),
                  if (event['lifecycleState'] != 'CANCELLED')
                    Wrap(spacing: 8, children: [
                      for (final option in const {
                        'GOING': 'जानेछु (Going)',
                        'MAYBE': 'सम्भवतः (Maybe)',
                        'DECLINED': 'जान्न (Decline)'
                      }.entries)
                        ChoiceChip(
                            key: ValueKey('detail-rsvp-${option.key}'),
                            label: Text(option.value),
                            selected: event['myRsvp'] == option.key,
                            onSelected:
                                _busy ? null : (_) => _rsvp(option.key)),
                    ]),
                  if (event['canManage'] == true) ...[
                    if (widget.api.chatAccountId != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: OutlinedButton.icon(
                          key: const ValueKey('detail-create-event-group'),
                          onPressed: _busy ? null : _createEventGroup,
                          icon: const Icon(Icons.groups_outlined),
                          label: Text(context.launchText(
                            ne: 'कार्यक्रम समूह बनाउनुहोस्',
                            en: 'Create event group',
                          )),
                        ),
                      ),
                    if (event['lifecycleState'] != 'CANCELLED')
                      Wrap(children: [
                        if (widget.onEdit != null)
                          TextButton(
                              onPressed:
                                  _busy ? null : () => _manage(widget.onEdit!),
                              child: const Text('सम्पादन (Edit event)')),
                        if (widget.onCancel != null)
                          TextButton(
                              onPressed: _busy
                                  ? null
                                  : () => _manage(widget.onCancel!),
                              child:
                                  const Text('रद्द गर्नुहोस् (Cancel event)')),
                      ]),
                    const HeritageHeading('कार्यक्रम इतिहास · Event history',
                        icon: Icons.history),
                    if (_historyFailed)
                      const Text('इतिहास उपलब्ध छैन। (History unavailable.)'),
                    if (_history != null && _history!.isEmpty)
                      const Text('इतिहास खाली छ। (No history.)'),
                    for (final row in _history ?? <Map<String, dynamic>>[])
                      Card(
                          child: ListTile(
                        title: Text('v${row['version']} · ${row['action']}'),
                        subtitle: Text(row['createdAt'] is String
                            ? formatNepalInstant(row['createdAt'] as String)
                            : ''),
                      )),
                  ],
                ],
              ]));
  }
}
