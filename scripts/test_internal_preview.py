import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('preview', Path(__file__).with_name('build_internal_preview.py'))
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)


class PreviewAdmissionTests(unittest.TestCase):
    def test_rejects_unapproved_destination_identity_and_debug_signing(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / 'internal.jks'
            store.write_bytes(b'not-a-real-keystore')
            env = {'KASHYAP_PREVIEW_APPROVED': 'true', 'KASHYAP_PREVIEW_EMAIL_ONLY': 'true',
                   'KASHYAP_STAGING_API_URL': 'https://staging.jyphra.com',
                   'KASHYAP_ANDROID_APPLICATION_ID': 'com.jyphra.kashyap.preview',
                   'KASHYAP_ANDROID_STORE_FILE': str(store),
                   'KASHYAP_ANDROID_STORE_PASSWORD': 'synthetic-password',
                   'KASHYAP_ANDROID_KEY_ALIAS': 'internal',
                   'KASHYAP_ANDROID_KEY_PASSWORD': 'synthetic-password'}
            env['KASHYAP_PREVIEW_CERT_SHA256'] = 'a' * 64
            self.assertEqual(preview.validate(env), ('https://staging.jyphra.com', env['KASHYAP_ANDROID_APPLICATION_ID']))
            for key, values in {
                'KASHYAP_PREVIEW_APPROVED': ['', 'false'],
                'KASHYAP_PREVIEW_EMAIL_ONLY': ['', 'false'],
                'KASHYAP_STAGING_API_URL': ['', 'http://staging.jyphra.com', 'https://localhost',
                    'https://10.0.2.2', 'https://staging.invalid', 'https://example.com',
                    'https://user:password@staging.jyphra.com', 'https://staging.jyphra.com?token=secret',
                    'https://staging.jyphra.com#secret', 'https://staging.jyphra.com/api', 'https://staging.jyphra.com:8443',
                    ' https://staging.jyphra.com', 'https://staging.jyphra.com\n', 'https://staging.example.org'],
                'KASHYAP_ANDROID_APPLICATION_ID': ['com.jyphra.kashyap', 'com.example.app.preview'],
                'KASHYAP_ANDROID_STORE_FILE': ['', '/missing-key.jks', 'relative-key.jks'],
                'KASHYAP_ANDROID_KEY_ALIAS': ['', 'androiddebugkey'],
                'KASHYAP_ANDROID_STORE_PASSWORD': [''],
                'KASHYAP_ANDROID_KEY_PASSWORD': [''],
                'KASHYAP_PREVIEW_CERT_SHA256': ['', 'not-a-certificate'],
            }.items():
                for value in values:
                    with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                        preview.validate({**env, key: value})
            debug = Path(directory) / 'debug.keystore'
            debug.write_bytes(b'synthetic')
            with self.assertRaises(ValueError):
                preview.validate({**env, 'KASHYAP_ANDROID_STORE_FILE': str(debug)})


class PushBuildTests(unittest.TestCase):
    def test_configures_only_complete_matching_android_firebase_options(self):
        env = {
            'KASHYAP_PREVIEW_FIREBASE_API_KEY': 'synthetic-key',
            'KASHYAP_PREVIEW_FIREBASE_ANDROID_APP_ID': '1:1234:android:ab01',
            'KASHYAP_PREVIEW_FIREBASE_MESSAGING_SENDER_ID': '1234',
            'KASHYAP_PREVIEW_FIREBASE_PROJECT_ID': 'fixture-project',
        }
        self.assertEqual(preview.android_firebase_defines(env), {
            'FIREBASE_API_KEY': 'synthetic-key', 'FIREBASE_APP_ID': '1:1234:android:ab01',
            'FIREBASE_MESSAGING_SENDER_ID': '1234', 'FIREBASE_PROJECT_ID': 'fixture-project',
        })
        self.assertEqual(preview.android_firebase_defines({}), {})
        with self.assertRaises(ValueError):
            preview.android_firebase_defines({'KASHYAP_PREVIEW_PUSH_REQUIRED': 'true'})
        for app_id in ['', '1:5678:android:abcd', '1:1234:ios:abcd']:
            with self.subTest(app_id=app_id), self.assertRaises(ValueError):
                preview.android_firebase_defines({**env, 'KASHYAP_PREVIEW_FIREBASE_ANDROID_APP_ID': app_id})


class FeaturePermitTests(unittest.TestCase):
    def test_reels_permitted_by_default_so_the_server_capability_decides(self):
        self.assertEqual(preview.feature_permit_defines({})['ENABLE_COMMUNITY_REELS'], 'true')
        self.assertEqual(preview.feature_permit_defines({'KASHYAP_PREVIEW_REELS_ENABLED': ''})['ENABLE_COMMUNITY_REELS'], 'true')
        self.assertEqual(preview.feature_permit_defines({'KASHYAP_PREVIEW_REELS_ENABLED': 'false'})['ENABLE_COMMUNITY_REELS'], 'false')

    def test_calls_remain_compiled_out_of_the_preview(self):
        self.assertEqual(preview.feature_permit_defines({'KASHYAP_PREVIEW_REELS_ENABLED': 'true'})['ENABLE_CHAT_CALL_SIGNALING'], 'false')


class ReadinessTests(unittest.TestCase):
    def test_requires_direct_https_postgres_and_storage_readiness(self):
        good = b'{"status":"ok","database":"up","mediaStorage":"up","databaseType":"real-postgresql"}'
        cases = [(200, good), (302, good), (503, good), (200, b'{}'),
                 (200, good.replace(b'real-postgresql', b'in-memory-pg-mem')),
                 (200, good.replace(b'"mediaStorage":"up"', b'"mediaStorage":"down"')),
                 (200, b'x' * 16385), (200, b'broken')]
        for status, payload in cases:
            with self.subTest(status=status, length=len(payload)), patch.object(preview, 'HTTPSConnection') as connect:
                http = connect.return_value
                http.getresponse.return_value.status = status
                http.getresponse.return_value.read.return_value = payload
                if status == 200 and payload == good:
                    self.assertEqual(preview.verify_readiness('https://staging.jyphra.com')['status'], 'ok')
                else:
                    with self.assertRaises(ValueError):
                        preview.verify_readiness('https://staging.jyphra.com')
                connect.assert_called_once_with('staging.jyphra.com', timeout=10)
                http.request.assert_called_once_with('GET', '/health/ready', headers={'Accept': 'application/json'})
                http.close.assert_called_once()


class SignerOutputTests(unittest.TestCase):
    def test_supported_tool_outputs_and_repeated_schemes(self):
        digest = 'a' * 64
        for prefix in ['Signer #1', 'V1 Signer:', 'V2 Signer:', 'V3 Signer:', 'V3.1 Signer:']:
            line = prefix + ' certificate SHA-256 digest: ' + digest
            self.assertEqual(preview.verified_certificate_digests(line), [digest])
        output = ('V2 Signer: certificate SHA-256 digest: ' + digest.upper() +
                  '\nV3 Signer: certificate SHA-256 digest: ' + digest)
        self.assertEqual(preview.verified_certificate_digests(output), [digest])

    def test_distinct_signers_are_not_collapsed(self):
        output = ('Signer #1 certificate SHA-256 digest: ' + 'a' * 64 +
                  '\nSigner #2 certificate SHA-256 digest: ' + 'b' * 64)
        self.assertEqual(len(preview.verified_certificate_digests(output)), 2)

    def test_unrecognized_or_malformed_output_provides_no_identity(self):
        for output in ['', 'V2 Signer: certificate SHA-256 digest: xyz',
                       'Unverified certificate SHA-256 digest: ' + 'a' * 64]:
            self.assertEqual(preview.verified_certificate_digests(output), [])


if __name__ == '__main__':
    unittest.main()
