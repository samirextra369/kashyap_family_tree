import 'package:flutter/foundation.dart';

const offlineReview = kDebugMode && bool.fromEnvironment('ENABLE_DEV_PREVIEW');

/// Build permits (ADR-0010). They default on, and a store build can force a
/// feature off. A permit never enables a feature; the server capability does.
const communityReelsPermitted =
    bool.fromEnvironment('ENABLE_COMMUNITY_REELS', defaultValue: true);
const chatCallsPermitted =
    bool.fromEnvironment('ENABLE_CHAT_CALL_SIGNALING', defaultValue: true);

/// Features the server has enabled for this member, already narrowed by the
/// build permits. Anything unknown or unreadable is treated as off.
class Capabilities {
  final bool communityReels, chatCalls, bsConversionApproved;
  const Capabilities({
    this.communityReels = false,
    this.chatCalls = false,
    this.bsConversionApproved = false,
  });
  static const none = Capabilities();

  factory Capabilities.fromServer(Object? body) => body is Map
      ? Capabilities(
          communityReels: communityReelsPermitted && body['communityReels'] == true,
          chatCalls: chatCallsPermitted && body['chatCalls'] == true,
          bsConversionApproved: body['bsConversionApproved'] == true)
      : none;
}
