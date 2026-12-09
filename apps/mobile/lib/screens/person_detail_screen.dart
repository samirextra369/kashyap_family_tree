import 'package:flutter/material.dart';
import '../models/person.dart';
import '../services/genealogy_api_service.dart';
import '../theme/app_theme.dart';
import '../widgets/heritage.dart';
import 'read_only_tree_screen.dart';
import 'member_disputes_screen.dart';

class PersonDetailScreen extends StatefulWidget {
  final String personId;
  final GenealogyApiService apiService;

  const PersonDetailScreen(
      {super.key, required this.personId, required this.apiService});

  @override
  State<PersonDetailScreen> createState() => _PersonDetailScreenState();
}

class _PersonDetailScreenState extends State<PersonDetailScreen> {
  PersonDetail? _person;
  late final GenealogyApiService _api;
  late final int _generation;
  bool _expired = false;
  bool get _current =>
      mounted &&
      !_expired &&
      identical(widget.apiService, _api) &&
      _api.pushSessionGeneration == _generation;
  void _sessionChanged() {
    if (mounted && !_current) {
      setState(() {
        _expired = true;
        _person = null;
        _isLoading = false;
        _error =
            'सत्र बदलियो; विवरण फेरि खोल्नुहोस्। (Session changed; reopen Person details.)';
      });
    }
  }

  bool _isLoading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _api = widget.apiService;
    _generation = _api.pushSessionGeneration;
    _api.sessionChanges.addListener(_sessionChanged);
    _fetchDetail();
  }

  Future<void> _fetchDetail() async {
    try {
      final data = await _api.getPerson(widget.personId);
      if (!_current) {
        return;
      }
      setState(() {
        _person = data;
        _isLoading = false;
      });
    } catch (_) {
      if (!_current) {
        return;
      }
      setState(() {
        _error = 'विवरण उपलब्ध छैन। (Person details unavailable.)';
        _isLoading = false;
      });
    }
  }

  @override
  void didUpdateWidget(covariant PersonDetailScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.apiService, widget.apiService) ||
        oldWidget.personId != widget.personId) {
      _expired = true;
      _sessionChanged();
    }
  }

  @override
  void dispose() {
    _api.sessionChanges.removeListener(_sessionChanged);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_isLoading) {
      return Scaffold(
        appBar: AppBar(title: const Text('विवरण लोड हुँदैछ...')),
        body: const Center(
            child: CircularProgressIndicator(color: AppTheme.saffron)),
      );
    }

    if (_error != null || _person == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('त्रुटि')),
        body: Center(child: Text(_error ?? 'विवरण फेला परेन')),
      );
    }

    final p = _person!;

    return Scaffold(
      appBar: AppBar(
        title: Text(p.primaryNameNepali,
            style: const TextStyle(fontWeight: FontWeight.bold)),
        actions: [
          if (p.isClaimed && widget.apiService.authToken != null)
            IconButton(
                icon: const Icon(Icons.flag_outlined),
                tooltip: 'दाबी विवाद (Dispute claim)',
                onPressed: () {
                  if (_current) {
                    Navigator.push(
                        context,
                        MaterialPageRoute(
                            builder: (_) => MemberDisputesScreen(
                                api: _api, personId: p.id)));
                  }
                }),
          IconButton(
            icon: const Icon(Icons.account_tree),
            tooltip: 'रुख हेर्नुहोस्',
            onPressed: () {
              if (!_current) return;
              Navigator.push(
                context,
                MaterialPageRoute(
                  builder: (_) => ReadOnlyTreeScreen(
                    rootPersonId: p.id,
                    apiService: widget.apiService,
                  ),
                ),
              );
            },
          )
        ],
      ),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // Profile Card
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Center(
                        child: Column(children: [
                      HeritageAvatar(
                          name: p.primaryNameNepali,
                          size: 96,
                          deceased: p.livingStatus == LivingStatus.deceased),
                      const SizedBox(height: 16),
                      Text(p.primaryNameNepali,
                          textAlign: TextAlign.center,
                          style: AppTheme.editorial.copyWith(fontSize: 28)),
                      if (p.primaryNameEnglish?.isNotEmpty == true)
                        Text(p.primaryNameEnglish!,
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: AppTheme.textMuted)),
                      const SizedBox(height: 8),
                      Chip(
                          label: Text(p.livingStatus == LivingStatus.living
                              ? 'जीवित · Living'
                              : 'स्मृतिमा · In loving memory')),
                    ])),
                    const Divider(height: 24),
                    _infoRow('शाखा (Branch)', p.branchName ?? '—'),
                    _infoRow('पुस्ता (Generation)',
                        p.generation != null ? 'G${p.generation}' : 'अज्ञात'),
                    _infoRow(
                        'जन्म मिति / वर्ष',
                        _formatPersonDate(
                          dateBs: p.birthDateBs,
                          yearBs: p.birthYearBs,
                          bsOnly: p.birthDateBsOnly,
                          label: p.birthDateLabel,
                        )),
                    if (p.livingStatus == LivingStatus.deceased)
                      _infoRow(
                          'स्वर्गारोहण मिति / वर्ष',
                          _formatPersonDate(
                            dateBs: p.deathDateBs,
                            yearBs: p.deathYearBs,
                            bsOnly: p.deathDateBsOnly,
                            label: p.deathDateLabel,
                          )),
                    _infoRow('जन्मस्थान (Birth Place)', p.birthPlace ?? '—'),
                    _infoRow('मूलघर (Mool Ghar)', p.moolGhar ?? '—'),
                    _infoRow('गोत्र (Gotra)', p.gotra ?? '—'),
                    if (p.currentAddress != null &&
                        p.currentAddress!.isNotEmpty)
                      _infoRow('हालको ठेगाना', p.currentAddress!),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 16),

            // Parents Section
            const Text('अभिभावकहरू (Parents)',
                style: TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
            const SizedBox(height: 8),
            if (p.parents.isEmpty)
              const Text('कुनै अभिभावक जोडिएको छैन',
                  style: TextStyle(color: AppTheme.textMuted, fontSize: 12))
            else
              ...p.parents.map((parent) => Card(
                    child: ListTile(
                      title: Text(
                          parent.fullNameNepali.isNotEmpty
                              ? parent.fullNameNepali
                              : 'अज्ञात अभिभावक',
                          style: const TextStyle(fontWeight: FontWeight.bold)),
                      subtitle: Text(parent.gender == Gender.male
                          ? 'पिता (Father)'
                          : 'आमा (Mother)'),
                      trailing: const Icon(Icons.chevron_right, size: 16),
                      onTap: () {
                        Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) => PersonDetailScreen(
                                personId: parent.targetPersonId,
                                apiService: widget.apiService),
                          ),
                        );
                      },
                    ),
                  )),
            const SizedBox(height: 16),

            // Spouses Section
            const Text('दम्पती (Spouses)',
                style: TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
            const SizedBox(height: 8),
            if (p.spouses.isEmpty)
              const Text('कुनै दम्पती जोडिएको छैन',
                  style: TextStyle(color: AppTheme.textMuted, fontSize: 12))
            else
              ...p.spouses.map((spouse) => Card(
                    child: ListTile(
                      title: Text(
                          spouse.fullNameNepali.isNotEmpty
                              ? spouse.fullNameNepali
                              : 'अज्ञात दम्पती',
                          style: const TextStyle(fontWeight: FontWeight.bold)),
                      subtitle: Text(spouse.marriageDateBs != null
                          ? 'विवाह: ${spouse.marriageDateBs}'
                          : 'दम्पती'),
                      trailing: const Icon(Icons.chevron_right, size: 16),
                      onTap: () {
                        Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) => PersonDetailScreen(
                                personId: spouse.targetPersonId,
                                apiService: widget.apiService),
                          ),
                        );
                      },
                    ),
                  )),
            const SizedBox(height: 16),

            // Children Section
            Text('सन्तानहरू (Children) (${p.children.length})',
                style:
                    const TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
            const SizedBox(height: 8),
            if (p.children.isEmpty)
              const Text('कुनै सन्तान जोडिएको छैन',
                  style: TextStyle(color: AppTheme.textMuted, fontSize: 12))
            else
              ...p.children.map((child) => Card(
                    child: ListTile(
                      title: Text(
                          child.fullNameNepali.isNotEmpty
                              ? child.fullNameNepali
                              : 'अज्ञात सन्तान',
                          style: const TextStyle(fontWeight: FontWeight.bold)),
                      subtitle: Text(child.gender == Gender.male
                          ? 'छोरा (Son)'
                          : 'छोरी (Daughter)'),
                      trailing: const Icon(Icons.chevron_right, size: 16),
                      onTap: () {
                        Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) => PersonDetailScreen(
                                personId: child.targetPersonId,
                                apiService: widget.apiService),
                          ),
                        );
                      },
                    ),
                  )),
          ],
        ),
      ),
    );
  }

  String _formatPersonDate({
    required String? dateBs,
    required int? yearBs,
    required bool bsOnly,
    required String? label,
  }) {
    if (bsOnly) {
      final trimmed = label?.trim();
      if (trimmed != null && trimmed.isNotEmpty) return trimmed;
      if (dateBs != null && dateBs.isNotEmpty) return '$dateBs BS (BS only)';
      if (yearBs != null) return '$yearBs BS (BS only)';
      return '—';
    }
    if (dateBs != null && dateBs.isNotEmpty) return dateBs;
    if (yearBs != null) return '$yearBs BS';
    return '—';
  }

  Widget _infoRow(String label, String value) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Expanded(child: Text(label,
              style: const TextStyle(color: AppTheme.textMuted, fontSize: 13))),
          const SizedBox(width: 12),
          Expanded(child: Text(value, textAlign: TextAlign.end,
              style: const TextStyle(
                  fontWeight: FontWeight.w600,
                  fontSize: 13,
                  color: AppTheme.textDark))),
        ],
      ),
    );
  }
}
