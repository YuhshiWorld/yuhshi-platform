"""
L20 screen checks for the web app (CLAUDE.md rule 11): every screen and state at 360, 390, 768 and
1280 px, light and dark, right to left, 200% text, reduced motion and keyboard only, with no console
errors, no sideways scrolling and no cut-off text. Serves `dist/` (an `expo export` preview build) and
answers the API from a fake, so every state can be reached.

    EXPO_PUBLIC_PREVIEW=1 npx expo export --platform web --output-dir dist
    python3 checks/l20.py [out-dir]
"""
import http.server
import json
import os
import socketserver
import sys
import threading
from functools import partial

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.join(HERE, '..', 'dist')
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/l20'
os.makedirs(OUT, exist_ok=True)
USER = 'usr_01JD3Z8K7Q2M4N5P6R7S8T9V0W'


class SpaHandler(http.server.SimpleHTTPRequestHandler):
    """Static files, and index.html for every app address (as the edge does)."""

    def log_message(self, *a):
        pass

    def send_head(self):
        path = self.translate_path(self.path)
        if not os.path.exists(path) or os.path.isdir(path):
            self.path = '/index.html'
        return super().send_head()


def serve():
    httpd = socketserver.ThreadingTCPServer(('127.0.0.1', 0), partial(SpaHandler, directory=DIST))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


class FakeApi:
    def __init__(self, signed_in=True, security_fails=False, age='needed', picture='avatar', signup=False, security='some'):
        self.signup = signup
        self.security = security
        self.picture = picture
        self.signed_in = signed_in
        self.security_fails = security_fails
        self.age = age

    def handle(self, route):
        req = route.request
        path = req.url.split('://', 1)[1].split('/', 1)[1]
        path = '/' + path.split('?')[0]
        body = lambda status, data: route.fulfill(status=status, content_type='application/json', body=json.dumps(data))
        if path == '/v1/auth/outside':
            return body(200, {'ok': True, 'providers': [{'id': 'google'}, {'id': 'microsoft'}, {'id': 'apple'}]})
        if path == '/v1/auth/email/start':
            return body(202, {'ok': True, 'codeId': 'cod_1', 'channel': 'email'})
        if path == '/v1/auth/code/start':
            to = json.loads(req.post_data or '{}').get('to', '')
            return body(202, {'ok': True, 'codeId': 'cod_1', 'last2': to[-2:] if '@' not in to else None})
        if path == '/v1/auth/code/finish':
            return body(400, {'ok': False, 'code': 'invalid', 'field': 'code', 'message': "That code isn't right. Check it and try again. 4 tries left."})
        if path == '/v1/auth/password':
            return body(401, {'ok': False, 'code': 'unauthenticated', 'message': "That didn't match. Check them and try again, or use \"Can't sign in?\"."})
        if path == '/v1/auth/approve/start':
            return body(201, {'ok': True, 'id': 'apr_1', 'poll': 'poll_secret', 'code': '482913', 'qrUrl': 'https://yuhshi.com/settings/security#approve=apr_1&code=482913'})
        if path == '/v1/auth/approve/poll':
            return body(200, {'ok': True, 'status': 'waiting'})
        if path == '/v1/recover/start':
            return body(202, {'ok': True, 'id': 'rcv_1', 'secret': 'rcv_secret', 'method': 'passport-friends', 'status': 'waiting-approvals', 'approvalsNeeded': 2})
        if path == '/v1/recover/status':
            return body(200, {'ok': True, 'status': 'waiting-approvals', 'readyAt': None, 'approvals': 1})
        if path == '/v1/auth/two-step':
            return body(401, {'ok': False, 'code': 'unauthenticated', 'field': 'code', 'message': "That code didn't work."})
        if path == '/v1/auth/two-step/key/options':
            return body(503, {'ok': False, 'code': 'unavailable', 'message': 'x'})
        if path == '/v1/auth/passkey/options':
            return body(503, {'ok': False, 'code': 'unavailable', 'message': 'x'})
        if path == '/v1/legal/notices':
            return body(201, {'ok': True, 'caseId': 'cas_01JDX4Q2M8N5P6R7S8T9V0W1Y2', 'dueBy': '2026-12-04T10:00:00.000Z'})
        if not self.signed_in:
            return body(401, {'ok': False, 'code': 'unauthenticated', 'message': 'Please sign in to continue.'})
        if path == '/v1/me':
            return body(200, {'ok': True, 'userId': USER, 'username': None if self.signup else 'ama.mensah', 'displayName': None if self.signup else 'Ama Mensah', 'namesSet': not self.signup, 'ageChecked': self.age == 'done', 'country': None if self.picture == 'no-country' else 'NG', 'signupComplete': not self.signup})
        if path == '/v1/me/security':
            full = self.security == 'full'
            return body(200, {'ok': True, 'email': {'masked': 'a***@e***.com'}, 'phone': {'last2': '78'} if full else None, 'password': {'set': full, 'setAt': '2026-11-30T10:00:00.000Z' if full else None},
                              'passkeys': 1 if full else 0, 'twoStep': {'app': full, 'keys': 1 if full else 0}, 'recoveryCodes': {'set': True, 'backupLeft': 7 if full else 10}, 'passportFriends': 3 if full else 0, 'restrictedUntil': '2026-12-04T10:00:00.000Z' if full else None,
                              'signupComplete': not self.signup, 'moneyReady': full, 'missing': [] if full else ['phone'], 'reminder': {'card': self.security == 'reminder', 'notify': self.security == 'reminder'},
                              'fixes': [] if full else ['add-phone', 'add-two-step', 'choose-passport-friends'],
                              'recentSignIns': [{'id': 'ses_1', 'deviceName': 'Chrome on Android', 'method': 'email-code', 'at': '2026-12-01T10:00:00.000Z', 'active': True, 'current': True},
                                                {'id': 'ses_2', 'deviceName': 'Safari on iOS with a very long device name that wraps', 'method': 'qr', 'at': '2026-11-20T10:00:00.000Z', 'active': False, 'current': False}]})
        if path == '/v1/me/two-step' and req.method == 'GET':
            full = self.security == 'full'
            return body(200, {'ok': True, 'app': {'on': full, 'since': '2026-12-02T10:00:00.000Z' if full else None},
                              'keys': [{'id': 'key_1', 'name': 'Security key on the office keyring with a long name', 'createdAt': '2026-12-02T10:00:00.000Z', 'lastUsedAt': None}] if full else [],
                              'backupCodesLeft': 7 if full else 10})
        if path == '/v1/me/two-step/app/start':
            if getattr(self, 'setup', None) == 'two-step-setup':
                return body(200, {'ok': True, 'secret': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'uri': 'otpauth://totp/Yuhshi:%40ama.mensah?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Yuhshi&algorithm=SHA1&digits=6&period=30'})
            return body(403, {'ok': False, 'code': 'confirmNeeded', 'message': "Confirm it's you first."})
        if path == '/v1/me/approvals' and req.method == 'GET':
            return body(200, {'ok': True, 'approvals': [{'id': 'apr_2', 'deviceName': 'Firefox on Windows', 'askedAt': '2026-12-03T09:00:00.000Z'}] if self.security == 'full' else []})
        if path.startswith('/v1/me/approvals/'):
            return body(403, {'ok': False, 'code': 'confirmNeeded', 'message': "Confirm it's you first."})
        if path == '/v1/me/recovery' and req.method == 'GET':
            return body(200, {'ok': True, 'requests': [{'id': 'rcv_2', 'method': 'passport-friends', 'status': 'waiting', 'askedAt': '2026-12-02T09:00:00.000Z', 'readyAt': None}] if self.security == 'full' else []})
        if path == '/v1/me/recovery-asks':
            return body(200, {'ok': True, 'asks': [{'id': 'rcv_3', 'person': {'displayName': 'Someone with a remarkably long display name indeed', 'username': 'someone.with.a.long.username'}, 'approvedByYou': False}] if self.security == 'full' else []})
        if path == '/v1/me/recovery-friends':
            return body(200, {'ok': True, 'friends': []})
        if path == '/v1/me/recovery-codes':
            return body(200, {'ok': True, 'recoveryCode': 'KQ7MP-4XN2R-H8WTB-3CVJD', 'backupCodes': ['7KQM-4XNR', 'H8WT-B3CV', 'JD2P-9LQX', 'M4RT-6YHB', 'C8NV-2KWP', 'X5QJ-7DLM', 'P3HB-9RTK', 'W6CX-4NVQ', 'L2YM-8JDP', 'T9KR-5BWH']})
        if path in ('/v1/me/password', '/v1/me/contacts/later', '/v1/me/security/reminder', '/v1/me/signup/finish'):
            return body(200, {'ok': True})
        if path == '/v1/me/contacts/start':
            return body(202, {'ok': True, 'codeId': 'cod_2'})
        if path == '/v1/me/signup/birth-date':
            d = json.loads(req.post_data or '{}').get('date', '')
            if d.startswith('201'):
                return body(403, {'ok': False, 'code': 'forbidden', 'adult': False, 'message': 'Yuhshi is for adults (18 and over). Nothing you entered has been kept.'})
            return body(200, {'ok': True, 'adult': True})
        if path == '/v1/usernames':
            return body(200, {'ok': True, 'username': json.loads(req.post_data or '{}').get('username'), 'changed': True})
        if path == '/v1/exchanges':
            p = lambda name, user, country: {'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9V' + name, 'displayName': user[0], 'username': user[1], 'country': country}
            base = {'length': 'classic', 'matching': 'explore-unknown', 'prompt': None, 'dueAt': '2026-12-05T10:00:00.000Z', 'turns': [], 'next': None, 'keepInTouch': {'mine': False, 'mutual': False}}
            return body(200, {'ok': True, 'exchanges': [
                {**base, 'id': 'xch_1', 'status': 'asked', 'role': 'invited', 'matching': 'passport-friends', 'partner': p('A1', ('Ana Souza', 'ana.souza'), 'BR')},
                {**base, 'id': 'xch_2', 'status': 'active', 'role': 'partner', 'prompt': 'insight', 'next': 'try', 'partner': p('A2', ('Someone with a remarkably long display name indeed', 'someone.with.a.long.username'), 'PH'),
                 'turns': [{'by': 'them', 'step': 'share', 'words': 'In Manila we say "Mabuhay" to welcome people. It means long live, and you hear it at airports, weddings and family parties.', 'card': None, 'at': '2026-12-02T08:00:00.000Z', 'photo': {'id': 'pho_2', 'status': 'checking'}, 'voice': {'id': 'med_2'}, 'video': {'id': 'med_3', 'status': 'checking', 'seconds': 41, 'aspect': 0.563, 'signed': True}}]},
                {**base, 'id': 'xch_3', 'status': 'active', 'role': 'asker', 'length': 'quick', 'partner': p('A3', ('Priya', 'priya.k'), 'IN'),
                 'turns': [{'by': 'me', 'step': 'share', 'words': 'Ẹ káàárọ̀ means good morning in Yorùbá.', 'card': None, 'at': '2026-12-02T08:00:00.000Z', 'video': {'id': 'med_4', 'status': 'shown', 'seconds': 4, 'aspect': 0.563, 'signed': False}}]},
                {**base, 'id': 'xch_4', 'status': 'completed', 'role': 'asker', 'length': 'deep', 'partner': p('A4', ('Thandi', 'thandi.m'), 'ZA'), 'keepInTouch': {'mine': True, 'mutual': False},
                 'turns': [{'by': 'me', 'step': 'share', 'words': 'Jollof rice', 'card': None, 'at': '2026-12-01T08:00:00.000Z', 'photo': {'id': 'pho_4', 'status': 'shown'}}, {'by': 'them', 'step': 'try', 'words': None, 'card': 'amazing', 'at': '2026-12-01T09:00:00.000Z'}]},
                {**base, 'id': 'xch_5', 'status': 'matching', 'role': 'asker', 'partner': None},
                {**base, 'id': 'xch_6', 'status': 'expired', 'role': 'asker', 'partner': p('A6', ('Sam', 'sam.us'), 'US')},
            ]})
        if path == '/v1/videos/sets':
            c = lambda n, user, country: {'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9V' + n, 'displayName': user[0], 'username': user[1], 'country': country}
            item = lambda i, title, who, country, desc=None: {'id': 'vid_' + i, 'format': 'glints', 'seconds': 41, 'aspect': 0.563, 'title': title, 'description': desc, 'language': 'en', 'country': country, 'creator': c(i, who, country), 'copies': {'main': {'bytes': 4200000, 'height': 720}, 'small': {'bytes': 980000, 'height': 360}}, 'comments': 'everyone', 'openToRequests': False, 'postedAt': '2026-12-02T08:00:00.000Z', 'mine': {'reaction': None, 'keepingUp': False}, 'loudness': {'integrated': -9.5, 'gainDb': -4.5, 'shortTerm': [-12, -10, -6, -9], 'stepSeconds': 0.5, 'music': False}, 'captions': CAPTIONS if i == 'V1' else None, 'saveable': i == 'V1', 'still': {'bytes': 18000}}
            return body(200, {'ok': True, 'set': {'format': 'glints', 'kind': 'fresh', 'size': 20, 'countries': 3, 'complete': False, 'end': {'words': "You've seen this set", 'choices': []}, 'autoAdvance': False, 'startsMuted': True, 'captionsOnByDefault': True, 'items': [
                item('V1', 'Sunday jollof at my grandmother’s house in Ibadan, from the pot to the table', ('Someone with a remarkably long display name indeed', 'someone.with.a.long.username'), 'NG', 'Smoky party jollof cooked over firewood. The bottom of the pot is the best part.'),
                item('V2', 'Frevo dancers in Recife', ('Ana Souza', 'ana.souza'), 'BR'),
                item('V3', None, ('Priya', 'priya.k'), 'IN'),
            ]}})
        if path.startswith('/v1/videos/') and path.endswith('/still'):
            return route.fulfill(status=200, content_type='image/jpeg', body=open(os.path.join(HERE, 'fixtures', 'still.jpg'), 'rb').read())
        if path.startswith('/v1/videos/') and (path.endswith('/file') or path.endswith('/save')):
            return route.fulfill(status=200, content_type='video/mp4', body=open(os.path.join(HERE, 'fixtures', 'portrait-vp9.mp4'), 'rb').read())
        if path.startswith('/v1/videos/') and path.endswith('/comments'):
            return body(200, {'ok': True, 'setting': 'everyone', 'held': False, 'comments': [
                {'id': 'cmt_1', 'words': 'I learned that the bottom of the pot has a name! In Accra we fight over it too.', 'status': 'shown', 'at': '2026-12-02T09:00:00.000Z', 'person': {'userId': 'usr_x1', 'displayName': 'Kofi Boateng', 'username': 'kofi.b', 'country': 'GH'}, 'mine': False},
                {'id': 'cmt_2', 'words': 'Ẹ ṣé o! Which rice do you use?', 'status': 'waiting', 'at': '2026-12-02T09:10:00.000Z', 'person': {'userId': USER, 'displayName': 'Ama Mensah', 'username': 'ama.mensah', 'country': 'NG'}, 'mine': True},
            ]})
        if path == '/v1/videos/available':
            return body(200, {'ok': True, 'available': json.loads(req.post_data or '{}').get('ids', [])})
        if path.startswith('/v1/videos/'):
            return body(201, {'ok': True, 'id': 'fil_1', 'seconds': 7, 'width': 270, 'height': 480, 'bytes': 54918, 'recorded': True})
        if path == '/v1/me/videos':
            mine = lambda i, status, stage, title, **k: {'id': 'vid_M' + i, 'format': k.get('format', 'glints'), 'seconds': 41, 'aspect': 0.563, 'title': title, 'description': None, 'language': 'en', 'country': 'NG', 'creator': None, 'copies': {'main': {'bytes': 4200000, 'height': 720}, 'small': None}, 'comments': 'everyone', 'openToRequests': False, 'postedAt': None, 'visibility': k.get('visibility', 'everyone'), 'holdComments': False, 'status': status, 'stage': stage, 'mayAskAgain': stage == 'removed', 'commentsWaiting': k.get('waiting', 0), 'reactions': k.get('reactions'), 'captions': CAPTIONS if i == '2' else None, 'saveable': i == '2'}
            return body(200, {'ok': True, 'items': [
                mine('1', 'submitted', 'person', 'Akwaaba: how we welcome guests'),
                mine('2', 'posted', None, 'Making kelewele on a Friday night with my cousins in Kumasi', reactions={'total': 14, 'kinds': {'learned-something': 6, 'made-me-smile': 5}}, waiting=2, format='yarns'),
                mine('3', 'requires-attention', 'removed', None, visibility='connected'),
                mine('4', 'submitted', 'checking', None, visibility='only-me'),
            ]})
        if path == '/v1/me/keep-up':
            return body(200, {'ok': True, 'withYou': 12, 'keepingUpWith': [{'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9VA1', 'displayName': 'Ana Souza', 'username': 'ana.souza', 'country': 'BR'}, {'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9VA2', 'displayName': 'Someone with a remarkably long display name indeed', 'username': 'someone.with.a.long.username', 'country': 'PH'}]})
        if path == '/v1/me/video-history':
            return body(200, {'ok': True, 'paused': False, 'days': 90, 'items': [{'id': 'vid_H1', 'format': 'glints', 'seconds': 30, 'aspect': 0.563, 'title': 'Frevo dancers in Recife', 'creator': {'userId': 'usr_x', 'displayName': 'Ana Souza', 'username': 'ana.souza', 'country': 'BR'}, 'copies': {'main': {'bytes': 1, 'height': 720}, 'small': None}}]})
        if path.startswith('/v1/exchanges/') and path.endswith('/video'):
            return body(202, {'ok': True, 'id': 'med_9', 'status': 'checking', 'seconds': 4})
        if path.startswith('/v1/exchanges/') and '/video/' in path:
            return route.fulfill(status=200, content_type='video/mp4', body=open(os.path.join(HERE, 'fixtures', 'portrait-vp9.mp4'), 'rb').read())
        if path.startswith('/v1/exchanges/') and '/photos/' in path:
            return route.fulfill(status=200, content_type='image/jpeg', body=open(os.path.join(HERE, '..', '..', '..', 'packages', 'scan', 'test', 'fixtures', 'cover-with-number.jpg'), 'rb').read())
        if path == '/v1/friends':
            return body(200, {'ok': True, 'friends': [{'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9VA1', 'displayName': 'Ana Souza', 'username': 'ana.souza', 'country': 'BR'}]})
        if path == '/v1/passport':
            return body(200, {'ok': True, 'stamps': [] if self.picture == 'no-stamps' else [{'country': 'BR', 'kind': 'cultural-exchange', 'awardedAt': '2026-11-20T10:00:00.000Z'}, {'country': 'ZA', 'kind': 'cultural-exchange', 'awardedAt': '2026-12-01T10:00:00.000Z'}]})
        if path == '/v1/me/lock-key':
            return body(200, {'ok': True, 'key': 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA'})
        if path == '/v1/ops':
            return body(503, {'ok': False, 'code': 'unavailable', 'message': 'Busy', 'retryable': True})
        if self.security_fails and path in ('/v1/sessions',):
            return body(500, {'ok': False, 'code': 'internal', 'message': 'x'})
        if path == '/v1/sessions':
            return body(200, {'ok': True, 'sessions': [
                {'id': 'ses_1', 'deviceName': 'Chrome on Android', 'method': 'email-link', 'signedInAt': '2026-12-01T10:00:00.000Z', 'current': True},
                {'id': 'ses_2', 'deviceName': 'Safari on iOS with a very long device name that wraps', 'method': 'passkey', 'signedInAt': '2026-11-20T10:00:00.000Z', 'current': False},
            ]})
        if path == '/v1/me/outside':
            return body(200, {'ok': True, 'connected': [{'provider': 'google', 'addedAt': '2026-11-30T10:00:00.000Z'}]})
        if path == '/v1/me/names':
            return body(200, {'ok': True, 'realName': 'Ama Serwaa Mensah', 'displayName': 'Ama Mensah'})
        if path == '/v1/usernames/check':
            name = req.url.split('name=')[-1]
            if name.startswith('ama'):
                return body(200, {'ok': True, 'free': False, 'reason': 'taken', 'message': 'x', 'suggestions': ['ama_mensah', 'ama.serwaa', 'ama2026']})
            return body(200, {'ok': True, 'free': True, 'username': name})
        if path == '/v1/blocks':
            return body(200, {'ok': True, 'blocked': [
                {'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9V0X', 'displayName': 'Kofi Boateng', 'username': 'kofi.b', 'blockedAt': '2026-11-30T10:00:00.000Z'},
                {'userId': 'usr_01JD3Z8K7Q2M4N5P6R7S8T9V0Y', 'displayName': 'Someone with a remarkably long display name indeed', 'username': 'someone.with.a.long.username', 'blockedAt': '2026-11-29T10:00:00.000Z'},
            ]})
        if path == '/v1/reports':
            return body(200, {'ok': True, 'reports': [
                {'id': 'rpt_1', 'reason': 'scam', 'subjectKind': 'person', 'status': 'decided', 'outcome': 'limit', 'createdAt': '2026-11-30T10:00:00.000Z', 'decidedAt': '2026-11-30T12:00:00.000Z', 'decisionId': 'dcs_1', 'appealUntil': '2099-01-01T00:00:00.000Z'},
                {'id': 'rpt_2', 'reason': 'self-harm', 'subjectKind': 'person', 'status': 'open', 'createdAt': '2026-12-01T09:00:00.000Z'},
                {'id': 'rpt_3', 'reason': 'harassment', 'subjectKind': 'person', 'status': 'decided', 'outcome': 'no-breach', 'createdAt': '2026-11-28T10:00:00.000Z', 'decidedAt': '2026-11-28T12:00:00.000Z', 'decisionId': 'dcs_3', 'appealUntil': '2099-01-01T00:00:00.000Z', 'appeal': {'status': 'open'}},
            ]})
        if path == '/v1/me/decisions':
            return body(200, {'ok': True, 'decisions': [
                {'id': 'dcs_2', 'outcome': 'limit', 'words': '', 'rule': 'stay-on-yuhshi', 'decidedAt': '2026-11-30T12:00:00.000Z', 'until': '2026-12-07T12:00:00.000Z', 'appealUntil': '2099-01-01T00:00:00.000Z'},
                {'id': 'dcs_5', 'outcome': 'content-removed', 'words': '', 'rule': 'intellectual-property', 'decidedAt': '2026-11-29T12:00:00.000Z', 'appealUntil': '2099-01-01T00:00:00.000Z'},
                {'id': 'dcs_4', 'outcome': 'reminder', 'words': '', 'rule': 'no-harassment', 'decidedAt': '2026-11-20T12:00:00.000Z', 'appealUntil': '2026-12-20T12:00:00.000Z', 'appeal': {'status': 'decided', 'outcome': 'upheld'}},
            ], 'limit': {'outcome': 'limit', 'until': '2026-12-07T12:00:00.000Z'}})
        if path.startswith('/v1/people/') and path.endswith('/picture'):
            spec = {'head': 'human', 'background': 'fusion', 'wings': 'leaf-pair', 'ring': 'orbit', 'sparks': 'many', 'pattern': 'dots'}
            if self.picture == 'initials':
                return body(200, {'ok': True, 'chosen': 'initials', 'shows': 'initials', 'avatar': None, 'cover': {'chosen': 'none', 'shows': 'none', 'spec': None}})
            cover = {'chosen': 'yuhshi', 'shows': 'yuhshi', 'spec': {'base': 'fusion', 'paths': 'double', 'sparks': 'many', 'pattern': 'rays'}}
            if self.picture == 'cover-none':
                cover = {'chosen': 'none', 'shows': 'none', 'spec': None}
            return body(200, {'ok': True, 'chosen': 'photo' if self.picture == 'photo-held' else 'avatar', 'shows': 'avatar', 'avatar': spec, 'cover': cover})
        if path == '/v1/me/photos':
            photos = [{'id': 'pho_1', 'kind': 'profile', 'status': 'held', 'reason': None, 'rule': 'adults-only'}] if self.picture == 'photo-held' else []
            if self.picture == 'cover-refused':
                photos = [{'id': 'pho_2', 'kind': 'cover', 'status': 'refused', 'reason': 'contact-details', 'rule': 'stay-on-yuhshi'}]
            return body(200, {'ok': True, 'photos': photos, 'settings': {'profile': 'connected', 'cover': 'connected'}})
        if path == '/v1/age-check/methods':
            return body(200, {'ok': True, 'methods': ['face-estimate-on-device', 'mobile-network', 'licensed-id']})
        if path == '/v1/age-check':
            return body(201, {'ok': True, 'checkId': 'agc_1', 'next': {'kind': 'on-device'}})
        if path.startswith('/v1/age-check/') and path.endswith('/finish'):
            if self.age == 'not-passed':
                return body(200, {'ok': True, 'passed': False, 'status': 'not-passed', 'message': 'x'})
            return body(202, {'ok': True, 'passed': False, 'status': 'pending', 'message': 'x'})
        if path == '/v1/passkeys':
            return body(200, {'ok': True, 'passkeys': [{'id': 'pk1', 'name': 'Pixel 8', 'addedAt': '2026-11-29T10:00:00.000Z'}]})
        return body(404, {'ok': False, 'code': 'notFound', 'message': 'Not found'})


SEED_OUTBOX = """
async ([user]) => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('yuhshi.db', 1); r.onupgradeneeded = () => { for (const t of ['outbox','drafts','data','media']) r.result.createObjectStore(t); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const put = (t, k, v) => new Promise((res) => { const tx = db.transaction(t, 'readwrite'); tx.objectStore(t).put(v, k); tx.oncomplete = res; });
  const base = { ownerId: user, priority: 'essential', payload: { text: 'Akwaaba' }, createdAt: '2026-12-01T09:00:00.000Z', occurredAt: '2026-12-01T09:00:00.000Z', attempts: 1, bytes: 400, type: 'phrase.saved', kind: 'phrase.saved', subject: 'phr_1' };
  await put('outbox', 'op_1', { ...base, opId: 'op_1', state: 'saved-locally' });
  await put('outbox', 'op_2', { ...base, opId: 'op_2', state: 'needs-attention', message: 'Finish the age check before contacting people.' });
  await put('drafts', 'd1', { id: 'd1', ownerId: user, kind: 'message', body: { text: 'half' }, savedAt: '2026-12-01T09:00:00.000Z', bytes: 200 });
  db.close();
}
"""

# Dual captions: the video's own line (Yoruba) and the viewer's language beneath it, long enough to wrap.
CAPTIONS = {'tracks': [
    {'lang': 'yo', 'made': 'creator', 'cues': [{'s': 0, 'e': 6.9, 't': 'Ìsàlẹ̀ ìkòkò ni gbogbo ènìyàn fẹ́ràn jùlọ, ẹ wò ó bí ó ti dùn tó'}]},
    {'lang': 'en', 'made': 'creator', 'cues': [{'s': 0, 'e': 6.9, 't': 'The bottom of the pot is everyone’s favourite part, look how good it is'}]},
]}

STATES = [
    # name, path, signed in, setup
    ('signin', '/signin', False, None),
    ('signin-check', '/signin', False, 'email'),
    ('signin-language', '/signin', False, 'language'),
    ('signin-code-wrong', '/signin', False, 'code-wrong'),
    ('signin-phone', '/signin', False, 'phone'),
    ('signin-password', '/signin', False, 'password'),
    ('signin-device', '/signin', False, 'device'),
    ('signin-qr', '/signin', False, 'qr'),
    ('signin-two-step', '/signin#twostep=tsk_1&app=1&keys=1', False, None),
    ('signin-two-step-wrong', '/signin#twostep=tsk_1&app=1&keys=0', False, 'two-step-wrong'),
    ('recover', '/recover', False, None),
    ('recover-waiting', '/recover', False, 'recover-friends'),
    ('signup-language', '/welcome', 'signup', None),
    ('signup-birth', '/welcome', 'signup', 'signup-birth'),
    ('signup-under18', '/welcome', 'signup', 'signup-under18'),
    ('signup-safe', '/welcome', 'signup', 'signup-safe'),
    ('signup-way', '/welcome', 'signup', 'signup-way'),
    ('signup-codes', '/welcome', 'signup', 'signup-codes'),
    ('signup-agree', '/welcome', 'signup', 'signup-agree'),
    ('security-full', '/settings/security', 'full', None),
    ('security-codes', '/settings/security', 'full', 'security-codes'),
    ('security-confirm', '/settings/security', 'full', 'security-confirm'),
    ('security-pause', '/settings/security', 'full', 'security-pause'),
    ('security-add-phone', '/settings/security', True, 'security-add-phone'),
    ('security-two-step-setup', '/settings/security', True, 'two-step-setup'),
    ('security-confirm-none', '/settings/security', True, 'confirm-none'),
    ('security-two-step-on', '/settings/security', 'full', 'two-step-section'),
    ('profile-reminder', '/profile', 'reminder', None),
    ('world-reminder', '/world', 'reminder', None),
    ('world', '/world', True, None),
    ('profile', '/profile', True, None),
    ('settings', '/settings', True, None),
    ('display', '/settings/display', True, None),
    ('language', '/settings/language', True, None),
    ('security', '/settings/security', True, None),
    ('security-error', '/settings/security', 'fail', None),
    ('storage', '/settings/storage', True, 'seed'),
    ('sign-out', '/settings/sign-out', True, 'seed'),
    ('offline', '/discover', True, 'offline'),
    ('not-found', '/nowhere', True, None),
    ('names', '/profile/names', True, None),
    ('username-taken', '/profile/username', True, 'username'),
    ('quick-hide', '/world', True, 'quick-hide'),
    ('settings-footer', '/settings', True, 'scroll-end'),
    ('safety', '/settings/safety', True, None),
    ('report-errors', '/settings/safety/report', True, 'report-empty'),
    ('report-urgent', '/settings/safety/report', True, 'report'),
    ('report-sent', '/settings/safety/report', True, 'report-send'),
    ('report-reasons', '/settings/safety/report', True, 'report-pick'),
    ('blocked', '/settings/safety/blocked', True, None),
    ('blocked-confirm', '/settings/safety/blocked', True, 'unblock'),
    ('my-reports', '/settings/safety/reports', True, None),
    ('decisions', '/settings/safety/decisions', True, None),
    ('appeal-open', '/settings/safety/decisions', True, 'appeal'),
    ('blocked-offline', '/settings/safety/blocked', True, 'offline'),
    ('help', '/settings/safety/help', True, None),
    ('help-offline', '/settings/safety/help', True, 'offline'),
    ('help-no-entry', '/settings/safety/help', True, 'country-FR'),
    ('signin-help', '/signin', False, 'help'),
    ('signin-legal', '/signin', False, 'legal'),
    ('legal', '/settings/safety/legal', True, 'legal-kind'),
    ('legal-missing', '/settings/safety/legal', True, 'legal-empty'),
    ('legal-sent', '/settings/safety/legal', True, 'legal-send'),
    ('counter-open', '/settings/safety/decisions', True, 'counter'),
    ('jump', '/settings', True, 'jump'),
    ('jump-dark', '/settings', True, 'jump-dark'),
    ('editor', '/yuhshi', True, 'editor'),
    ('editor-light', '/yuhshi', True, 'editor-light'),
    ('editor-filters', '/yuhshi', True, 'editor-filters'),
    ('editor-text', '/yuhshi', True, 'editor-text'),
    ('editor-blur', '/yuhshi', True, 'editor-blur'),
    ('discover', '/discover', True, None),
    ('discover-set', '/discover', True, 'video-set'),
    ('discover-data-saver', '/discover', True, 'video-data-saver'),
    ('discover-comments', '/discover', True, 'video-comments'),
    ('discover-end', '/discover', True, 'video-end'),
    ('discover-react', '/discover', True, 'video-react'),
    ('discover-more', '/discover', True, 'video-more'),
    ('discover-controls', '/discover', True, 'video-controls'),
    ('discover-radial', '/discover', True, 'video-radial'),
    ('discover-locked', '/discover', True, 'video-locked'),
    ('discover-download', '/discover', True, 'video-download'),
    ('discover-downloads', '/discover', True, 'video-downloads'),
    ('discover-post', '/discover/post', True, None),
    ('discover-post-chosen', '/discover/post', True, 'post-chosen'),
    ('discover-post-missing', '/discover/post', True, 'post-missing'),
    ('discover-post-music', '/discover/post', True, 'post-music'),
    ('discover-post-captions', '/discover/post', True, 'post-captions'),
    ('discover-post-saveable', '/discover/post', True, 'post-saveable'),
    ('discover-mine-save', '/discover/mine', True, 'mine-save'),
    ('discover-mine-manage', '/discover/mine', True, 'mine-manage'),
    ('discover-mine-share', '/discover/mine', True, 'mine-share'),
    ('discover-mine-shared', '/discover/mine', True, 'mine-shared'),
    ('discover-post-caption-start', '/discover/post', True, 'post-caption-start'),
    ('discover-captions', '/discover', True, 'video-captions'),
    ('discover-mine-captions', '/discover/mine', True, 'mine-captions'),
    ('discover-mine', '/discover/mine', True, None),
    ('discover-mine-end', '/discover/mine', True, 'scroll-end'),
    ('settings-video', '/settings/video', True, None),
    ('settings-video-end', '/settings/video', True, 'scroll-end'),
    ('yuhshi', '/yuhshi', True, None),
    ('yuhshi-end', '/yuhshi', True, 'scroll-end'),
    ('yuhshi-turn', '/yuhshi', True, 'turn-empty'),
    ('yuhshi-video', '/yuhshi', True, 'video-added'),
    ('yuhshi-attach', '/yuhshi', True, 'turn-attach'),
    ('yuhshi-cards', '/yuhshi', True, 'turn-cards'),
    ('yuhshi-card-chosen', '/yuhshi', True, 'turn-card-chosen'),
    ('yuhshi-video-save', '/yuhshi', True, 'video-save'),
    ('video-editor', '/yuhshi', True, 'video-editor'),
    ('video-editor-cant', '/yuhshi', True, 'video-cant'),
    ('video-editor-parts', '/yuhshi', True, 'video-editor-parts'),
    ('video-editor-speed', '/yuhshi', True, 'video-editor-speed'),
    ('video-editor-filters', '/yuhshi', True, 'video-editor-filters'),
    ('video-editor-text', '/yuhshi', True, 'video-editor-text'),
    ('video-editor-sound', '/yuhshi', True, 'video-editor-sound'),
    ('yuhshi-country', '/yuhshi', True, 'no-country'),
    ('yuhshi-feedback', '/yuhshi', True, 'feedback'),
    ('yuhshi-languages', '/yuhshi', True, 'languages'),
    ('passport', '/world', True, None),
    ('jump-none', '/settings', True, 'jump-none'),
    ('age-choose', '/settings/age-check', True, None),
    ('age-choose-first', '/settings/age-check', True, 'age-start'),
    ('age-waiting', '/settings/age-check', True, 'age-on-device'),
    ('age-not-passed', '/settings/age-check#check=agc_1', True, 'age-not-passed'),
    ('age-done', '/settings/age-check', True, 'age-done'),
    ('age-offline', '/settings/age-check', True, 'offline'),
    ('picture', '/profile/picture', True, None),
    ('picture-photo-held', '/profile/picture', True, 'photo-held'),
    ('picture-initials', '/profile/picture', True, 'initials'),
    ('picture-offline', '/profile/picture', True, 'offline'),
    ('avatar-maker', '/profile/avatar', True, None),
    ('avatar-maker-end', '/profile/avatar', True, 'scroll-end'),
    ('cover', '/profile/cover', True, None),
    ('cover-none', '/profile/cover', True, 'cover-none'),
    ('cover-refused', '/profile/cover', True, 'cover-refused'),
    ('cover-end', '/profile/cover', True, 'scroll-end'),
    ('profile-cover-none', '/profile', True, 'cover-none'),
]

CHECK = r"""
() => {
  const problems = [];
  const doc = document.scrollingElement;
  if (doc.scrollWidth > doc.clientWidth + 1) {
    let widest = null;
    for (const el of document.querySelectorAll('#root *')) { const r = el.getBoundingClientRect(); if (r.right > doc.clientWidth + 1 && (!widest || r.width < widest.w)) widest = { w: r.width, t: (el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 30) }; }
    problems.push('page scrolls sideways' + (widest ? ' (at ' + widest.t + ')' : ''));
  }
  for (const el of document.querySelectorAll('#root *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || el.closest('[aria-hidden="true"]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    // Fully off screen on purpose (a skip link until it gets focus) is fine; partly off screen is not.
    const parked = r.right <= 0 || r.left >= window.innerWidth;
    if (!parked && (r.right > window.innerWidth + 1 || r.left < -1)) {
      if (el.children.length === 0 && el.textContent.trim()) problems.push('outside the screen: ' + el.textContent.trim().slice(0, 40));
    }
    // Squeezed: words broken into one or two letters per line because their box is too narrow.
    if (el.children.length === 0 && el.textContent.trim().length > 3 && r.width < parseFloat(cs.fontSize) * 1.6 && r.height > parseFloat(cs.fontSize) * 2.5) problems.push('squeezed: ' + el.textContent.trim().slice(0, 30));
    // Screen-reader-only text (clipped to 1 px on purpose) is not a layout problem.
    const srOnly = r.width <= 1 || r.height <= 1 || cs.clip.startsWith('rect') || cs.clipPath === 'inset(50%)';
    if (!srOnly && el.children.length === 0 && el.textContent.trim() && (cs.overflow === 'hidden' || cs.textOverflow === 'ellipsis')) {
      // Real clipping hides at least part of a letter: more than 4 px, not a line-height rounding.
      if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 4) problems.push('cut off: ' + el.textContent.trim().slice(0, 40));
    }
  }
  // Words broken mid-word: a word longer than three letters drawn on two lines.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const el = node.parentElement;
    if (!el || el.closest('[aria-hidden="true"]') || el.getClientRects().length === 0 || el.closest('details:not([open]) > :not(summary)') || getComputedStyle(el).visibility === 'hidden') continue;
    const re = /[^\s·/@.,()\-_\u200B]{4,}/g;
    let m;
    while ((m = re.exec(node.textContent))) {
      const range = document.createRange();
      range.setStart(node, m.index); range.setEnd(node, m.index + m[0].length);
      const tops = new Set([...range.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top)));
      if (tops.size > 1) problems.push('word broken: ' + m[0].slice(0, 30));
    }
  }
  // Nothing may cover the tab bar: the middle of every tab must belong to the tab bar.
  // Quick hide covers everything on purpose, the tab bar included, and so does an open modal dialog ("Confirm it's you").
  for (const tab of document.querySelector('[data-testid="neutral-screen"], [role="dialog"][aria-modal="true"]') ? [] : document.querySelectorAll('[data-testid="tab-bar"] [role="tab"]')) {
    const q = tab.getBoundingClientRect();
    const hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
    if (hit && !hit.closest('[data-testid="tab-bar"]')) problems.push('covers the tab bar: ' + (hit.textContent || hit.tagName).trim().slice(0, 30));
  }
  // Proportion, not only breakage (owner, 2026-12-02): the top bar is one row, and in the compact layout
  // (below 360 CSS px: small phones, browser zoom, very large text) cards keep at least 88% of the width.
  const title = document.querySelector('[data-testid="screen-title"]');
  const ends = [...document.querySelectorAll('[data-testid="sync-pill"], [data-testid="quick-hide"]')];
  if (title && ends.length) {
    const t = title.getBoundingClientRect();
    for (const e of ends) { const q = e.getBoundingClientRect(); if (q.height && q.top >= t.bottom - 2) problems.push('top bar: status dropped under the title'); }
    const mids = ends.map((e) => { const q = e.getBoundingClientRect(); return q.top + q.height / 2; });
    if (mids.length > 1 && Math.max(...mids) - Math.min(...mids) > 4) problems.push('top bar: status and Quick hide not on one line');
  }
  // The staff console and the public site mark their top bars (data-part="top-bar"): the controls stay on one row,
  // and only the title (data-part="top-bar-title") may take a row of its own below them in the compact layout.
  for (const bar of document.querySelectorAll('[data-part="top-bar"]')) {
    const kids = [...bar.children].filter((e) => { const q = e.getBoundingClientRect(); return q.width && q.height; });
    const titleEl = kids.find((e) => e.matches('[data-part="top-bar-title"]'));
    const rects = kids.filter((e) => e !== titleEl).map((e) => e.getBoundingClientRect());
    const mids = rects.map((q) => q.top + q.height / 2);
    if (mids.length > 1 && Math.max(...mids) - Math.min(...mids) > 4) problems.push('top bar on two rows');
    if (titleEl) { const t = titleEl.getBoundingClientRect(); if (rects.some((q) => q.top >= t.bottom - 2)) problems.push('top bar: a control dropped under the title'); }
  }
  if (window.innerWidth < 360) {
    // Cards are marked by @yuhshi/ui (data-part="card"); fields and buttons inside a card are naturally narrower.
    for (const el of document.querySelectorAll('[data-part="card"]')) {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const boxed = r.width > 0;
      if (boxed && r.width > window.innerWidth * 0.5 && r.width < window.innerWidth * 0.88 && !el.closest('[data-testid="tab-bar"]')) problems.push('card too narrow for compact layout: ' + Math.round(r.width / window.innerWidth * 100) + '% of the width');
      if (boxed && r.width > window.innerWidth * 0.5) {
        const inside = r.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        if (inside < window.innerWidth * 0.8 && parseFloat(cs.paddingLeft) > 8) problems.push('card padding too wide for compact layout');
      }
    }
  }
  return [...new Set(problems)].slice(0, 10);
}
"""


def run():
    httpd = serve()
    base = f'http://127.0.0.1:{httpd.server_address[1]}'
    report = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        combos = []
        for width in (360, 390, 768, 1280):
            for scheme in ('light', 'dark'):
                combos.append((width, scheme, 'en', 1))
        for width in (360, 1280):
            combos.append((width, 'light', 'ar', 1))
            combos.append((width, 'dark', 'ar', 1))
        for width in (360, 390, 768):
            combos.append((width, 'light', 'en', 2))
        combos.append((390, 'light', 'ar', 2))
        if os.environ.get('L20_CI'):
            # CI: the most fragile sizes of every state; the full matrix runs before each screen PR.
            combos = [(360, 'light', 'en', 1), (360, 'light', 'en', 2), (390, 'dark', 'ar', 1), (768, 'light', 'en', 1), (1280, 'dark', 'en', 1)]
        only = os.environ.get('L20_ONLY')
        if only:
            combos = [c for c in combos if f'{c[0]}-{c[1]}-{c[2]}-x{c[3]}'.find(only) >= 0]
        states = [st for st in STATES if not os.environ.get('L20_STATES') or any(st[0].startswith(x) for x in os.environ['L20_STATES'].split(','))]
        for width, scheme, lang, zoom in combos:
            for name, path, signed, setup in states:
                # 200% text is browser zoom: half as many CSS pixels across, drawn at twice the density.
                ctx = browser.new_context(viewport={'width': width // zoom, 'height': 800 // zoom}, device_scale_factor=zoom, color_scheme=scheme, reduced_motion='reduce')
                page = ctx.new_page()
                errors = []
                page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
                page.on('pageerror', lambda e: errors.append(str(e)))
                api = FakeApi(signed_in=bool(signed), security_fails=(signed == 'fail'), signup=(signed == 'signup'), security={'full': 'full', 'reminder': 'reminder'}.get(str(signed), 'some'), age={'age-done': 'done', 'age-not-passed': 'not-passed'}.get(setup or '', 'needed'), picture={'photo-held': 'photo-held', 'initials': 'initials', 'cover-none': 'cover-none', 'cover-refused': 'cover-refused', 'no-country': 'no-country'}.get(setup or '', 'avatar'))
                api.setup = setup
                page.route('**/v1/**', api.handle)
                page.add_init_script(f"localStorage.setItem('yuh_lang', '{lang}'); localStorage.setItem('yuh_country', '{'FR' if setup == 'country-FR' else 'NG'}');")
                if setup == 'seed':
                    page.goto(base + '/signin')
                    page.evaluate(SEED_OUTBOX, [USER])
                if setup == 'offline':
                    ctx.set_offline(False)
                page.goto(base + path)
                page.wait_for_timeout(900)
                if setup == 'offline':
                    ctx.set_offline(True)
                    page.evaluate("window.dispatchEvent(new Event('offline'))")
                    page.wait_for_timeout(300)
                if setup == 'email':
                    page.get_by_test_id('email').fill('ama@example.com')
                    page.get_by_test_id('continue-email').click()
                    page.wait_for_timeout(500)
                if setup == 'code-wrong':
                    page.get_by_test_id('email').fill('ama@example.com')
                    page.get_by_test_id('continue-email').click()
                    page.wait_for_timeout(400)
                    page.get_by_test_id('code').fill('111111')
                    page.get_by_test_id('code-continue').click()
                    page.wait_for_timeout(400)
                if setup == 'phone':
                    page.get_by_test_id('channel-phone').click()
                    page.wait_for_timeout(200)
                if setup == 'password':
                    page.get_by_test_id('continue-password').click()
                    page.wait_for_timeout(300)
                    page.get_by_test_id('password-who').fill('someone.with.a.long.username')
                    page.get_by_test_id('password').fill('wrong password here')
                    page.get_by_test_id('password-continue').click()
                    page.wait_for_timeout(400)
                if setup == 'device':
                    page.get_by_test_id('continue-other-device').click()
                    page.wait_for_timeout(300)
                    page.get_by_test_id('device-who').fill('ama.mensah')
                    page.get_by_test_id('device-ask').click()
                    page.wait_for_timeout(500)
                if setup == 'qr':
                    page.get_by_test_id('continue-qr').click()
                    page.wait_for_timeout(600)
                if setup == 'recover-friends':
                    page.get_by_role('radio').nth(2).click()
                    page.get_by_test_id('recover-who').fill('ama.mensah')
                    page.get_by_test_id('recover-start').click()
                    page.wait_for_timeout(600)
                if setup and setup.startswith('signup-'):
                    order = ['signup-birth', 'signup-safe', 'signup-way', 'signup-codes', 'signup-agree']
                    target = 'signup-safe' if setup == 'signup-under18' else setup
                    page.get_by_test_id('signup-next').click()
                    page.wait_for_timeout(300)
                    if setup == 'signup-under18':
                        page.get_by_test_id('birth-day').fill('4')
                        page.get_by_test_id('birth-month').fill('7')
                        page.get_by_test_id('birth-year').fill('2012')
                        page.get_by_test_id('signup-next').click()
                        page.wait_for_timeout(400)
                    elif order.index(target) > 0:
                        page.get_by_test_id('birth-day').fill('4')
                        page.get_by_test_id('birth-month').fill('7')
                        page.get_by_test_id('birth-year').fill('1996')
                        page.get_by_test_id('signup-next').click()
                        page.wait_for_timeout(300)
                        page.get_by_test_id('real-name').fill('Ama Serwaa Mensah')
                        page.get_by_test_id('signup-next').click()
                        page.wait_for_timeout(300)
                        page.locator('input[data-testid="signup-username"]').fill('serwaa.m')
                        page.wait_for_timeout(900)
                        page.get_by_test_id('signup-next').click()
                        page.wait_for_timeout(300)
                        page.get_by_test_id('display-name').fill('Ama')
                        page.get_by_test_id('signup-next').click()
                        page.wait_for_timeout(400)
                        if order.index(target) > 1:
                            page.get_by_test_id('safe-later').click()
                            page.wait_for_timeout(300)
                        if order.index(target) > 2:
                            page.get_by_test_id('signup-password').fill('river lantern copper meadow')
                            page.get_by_test_id('signup-password-save').click()
                            page.wait_for_timeout(600)
                        if order.index(target) > 3:
                            page.get_by_test_id('codes-saved').click()
                            page.get_by_test_id('signup-next').click()
                            page.wait_for_timeout(300)
                if setup == 'security-codes':
                    page.get_by_test_id('codes-new').click()
                    page.wait_for_timeout(500)
                if setup == 'security-confirm':
                    page.get_by_test_id('approve-apr_2').click()
                    page.wait_for_timeout(600)
                if setup == 'two-step-wrong':
                    page.get_by_test_id('two-step-code').fill('111111')
                    page.get_by_test_id('two-step-continue').click()
                    page.wait_for_timeout(400)
                if setup == 'two-step-section':
                    page.get_by_test_id('two-step-section').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup in ('two-step-setup', 'confirm-none'):
                    page.get_by_test_id('two-step-app-start').click()
                    page.wait_for_timeout(700)
                if setup == 'security-pause':
                    page.get_by_test_id('pause').click()
                    page.wait_for_timeout(300)
                if setup == 'security-add-phone':
                    page.get_by_test_id('fix-add-phone').click()
                    page.wait_for_timeout(300)
                if setup == 'username':
                    page.get_by_test_id('handle').fill('amamensah')
                    page.wait_for_timeout(900)
                if setup == 'quick-hide':
                    page.get_by_test_id('quick-hide').click()
                    page.wait_for_timeout(300)
                if setup == 'scroll-end':
                    page.evaluate("document.querySelectorAll('div').forEach(d => { if (d.scrollHeight > d.clientHeight + 10) d.scrollTop = d.scrollHeight; })")
                    page.wait_for_timeout(300)
                if setup in ('report', 'report-send'):
                    page.get_by_test_id('report-username').fill('@kofi.b')
                    page.get_by_test_id('report-why').click()
                    page.get_by_test_id('report-reasons').wait_for()
                    page.get_by_role('radio', name='Someone may hurt themselves', exact=False).first.click() if lang == 'en' else page.get_by_role('radio').nth(3).click()
                    page.wait_for_timeout(200)
                if setup in ('report', 'report-send'):
                    page.get_by_test_id('report-reasons').wait_for(state='detached')
                if setup == 'report-pick':
                    page.get_by_test_id('report-why').click()
                    page.get_by_test_id('report-reasons').wait_for()
                    page.wait_for_timeout(500)
                if setup == 'report-send':
                    page.get_by_test_id('report-send').click()
                    page.wait_for_timeout(500)
                if setup == 'report-empty':
                    page.get_by_test_id('report-send').click()
                    page.wait_for_timeout(300)
                if setup == 'unblock':
                    page.get_by_test_id('unblock-usr_01JD3Z8K7Q2M4N5P6R7S8T9V0X').click()
                    page.wait_for_timeout(200)
                if setup == 'appeal':
                    page.get_by_test_id('appeal-dcs_2').click()
                    page.wait_for_timeout(200)
                if setup == 'help':
                    page.get_by_test_id('signin-help-row').click()
                    page.wait_for_timeout(500)
                if setup == 'legal':
                    page.get_by_test_id('signin-legal-row').click()
                    page.wait_for_timeout(500)
                    page.get_by_role('radio').first.click()
                    page.wait_for_timeout(200)
                if setup in ('legal-kind', 'legal-empty', 'legal-send'):
                    page.get_by_role('radio').first.click()
                    page.wait_for_timeout(200)
                if setup == 'legal-empty':
                    page.get_by_test_id('legal-send').click()
                    page.wait_for_timeout(300)
                if setup == 'legal-send':
                    for f, v in (('work', 'My photo of Lagos harbour, posted on my site in 2025'), ('where', '@kofi.b, the third photo'), ('name', 'Ama Mensah'), ('email', 'ama@example.com'), ('signature', 'Ama Mensah')):
                        page.get_by_test_id('legal-' + f).fill(v)
                    page.get_by_test_id('legal-goodFaith').click()
                    page.get_by_test_id('legal-accurate').click()
                    page.get_by_test_id('legal-send').click()
                    page.wait_for_timeout(500)
                if setup and setup.startswith('editor'):
                    page.evaluate("""() => { const c = document.createElement('canvas'); c.width = 1200; c.height = 900; const x = c.getContext('2d');
                      const g = x.createLinearGradient(0, 0, 1200, 900); g.addColorStop(0, '#d7bd96'); g.addColorStop(1, '#3a312a'); x.fillStyle = g; x.fillRect(0, 0, 1200, 900);
                      x.fillStyle = '#f6ede4'; x.beginPath(); x.arc(600, 420, 220, 0, 7); x.fill(); void window.yuhshiEditPhoto(c.toDataURL('image/jpeg'), 'exchange'); }""")
                    page.wait_for_timeout(1200)
                    tool = {'editor-light': 'light', 'editor-filters': 'filters', 'editor-text': 'text', 'editor-blur': 'blur'}.get(setup)
                    if tool:
                        page.get_by_test_id('editor-tool-' + tool).click()
                        page.wait_for_timeout(200)
                    if setup == 'editor-light':
                        page.get_by_test_id('editor-light-warmth-more').click()
                        page.get_by_test_id('editor-light-vignette-more').click()
                    if setup == 'editor-filters':
                        page.get_by_test_id('editor-filter-fusion').click()
                    if setup == 'editor-text':
                        page.get_by_test_id('editor-text').fill('Ẹ káàárọ̀ from Lagos')
                        page.get_by_test_id('editor-add-text').click()
                    if setup == 'editor-blur':
                        page.get_by_test_id('editor-add-blur').click()
                    page.wait_for_timeout(400)
                if setup == 'feedback':
                    page.get_by_test_id('feedback-xch_4').scroll_into_view_if_needed()
                    page.get_by_test_id('feedback-safety-concern-xch_4').click()
                    page.wait_for_timeout(200)
                if setup == 'languages':
                    page.get_by_role('radio', name='Shared language', exact=False).first.click() if lang == 'en' else page.get_by_test_id('yuhshi-meet').get_by_role('radio').nth(3).click()
                    page.wait_for_timeout(300)
                    page.get_by_test_id('languages').scroll_into_view_if_needed()
                if setup and setup.startswith('video-editor'):
                    page.route('**/l20-video.mp4', lambda r: r.fulfill(status=200, content_type='video/mp4', body=open(os.path.join(HERE, 'fixtures', 'portrait-vp9.mp4'), 'rb').read()))
                    page.evaluate("() => fetch('/l20-video.mp4').then((r) => r.blob()).then((b) => { void window.yuhshiEditVideo(b); })")
                    page.get_by_test_id('video-editor-split').wait_for()
                    page.wait_for_timeout(600)
                    tool = {'video-editor-speed': 'speed', 'video-editor-filters': 'filters', 'video-editor-text': 'text', 'video-editor-sound': 'sound'}.get(setup)
                    if setup == 'video-editor-parts':
                        page.get_by_test_id('video-editor-forward').click()
                        page.get_by_test_id('video-editor-forward').click()
                        page.wait_for_timeout(300)
                        page.get_by_test_id('video-editor-split').click()
                        page.get_by_test_id('video-part-1-earlier').scroll_into_view_if_needed()
                    if tool:
                        page.get_by_test_id('video-editor-tool-' + tool).click()
                        page.wait_for_timeout(200)
                    if setup == 'video-editor-speed':
                        page.get_by_test_id('video-speed-1.5').click()
                    if setup == 'video-editor-filters':
                        page.get_by_test_id('video-filter-horizon').click()
                    if setup == 'video-editor-text':
                        page.get_by_test_id('editor-text').fill('Ẹ káàárọ̀ from Lagos')
                        page.get_by_test_id('editor-add-text').click()
                    page.wait_for_timeout(500)
                if setup == 'video-data-saver':
                    # Mobile data with Data Saver: the still and the size come first, nothing plays until a tap.
                    page.add_init_script("Object.defineProperty(navigator, 'connection', { value: { type: 'cellular', saveData: true, addEventListener() {}, removeEventListener() {} } })")
                    page.reload()
                    page.get_by_test_id('video-watch').click()
                    page.get_by_test_id('still-image-vid_V1').wait_for()
                    page.wait_for_timeout(600)
                if setup in ('video-set', 'video-comments', 'video-end', 'video-download', 'video-downloads', 'video-react', 'video-more', 'video-controls', 'video-radial', 'video-locked', 'video-captions'):
                    page.get_by_test_id('video-watch').click()
                    page.get_by_test_id('video-next').wait_for()
                    page.wait_for_timeout(400)
                if setup == 'video-captions':
                    page.get_by_test_id('video-captions').wait_for()
                    page.wait_for_timeout(300)
                if setup in ('mine-captions', 'mine-share', 'mine-shared', 'mine-save', 'mine-manage'):
                    page.get_by_test_id('mine-manage-vid_M2').scroll_into_view_if_needed()
                    page.get_by_test_id('mine-manage-vid_M2').click()
                    page.get_by_test_id('mine-sheet-vid_M2').wait_for()
                    page.wait_for_timeout(500)
                if setup == 'mine-captions':
                    page.get_by_test_id('mine-captions-vid_M2').click()
                    page.get_by_test_id('caption-line-0').wait_for()
                    page.get_by_test_id('caption-line-0').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'video-comments':
                    page.get_by_test_id('video-comments').click()
                    page.get_by_test_id('comment-send-vid_V1').scroll_into_view_if_needed()
                    page.wait_for_timeout(400)
                if setup == 'video-react':
                    page.get_by_test_id('video-react').click()
                    page.get_by_test_id('sheet-react').wait_for()
                    page.wait_for_timeout(300)
                if setup in ('video-controls', 'video-locked'):
                    page.get_by_test_id('video-open-controls').click()
                    page.get_by_test_id('video-controls').wait_for()
                    page.wait_for_timeout(300)
                if setup == 'video-locked':
                    page.get_by_test_id('video-lock').click()
                    page.get_by_test_id('video-unlock').wait_for()
                if setup == 'video-radial':
                    box = page.get_by_test_id('video-surface').bounding_box()
                    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
                    page.mouse.down()
                    page.wait_for_timeout(900)
                    page.mouse.up()
                    page.wait_for_timeout(400)
                    if page.get_by_test_id('video-radial').count() == 0:
                        page.get_by_test_id('sheet-more').wait_for()
                if setup == 'video-more':
                    page.get_by_test_id('video-more').click()
                    page.get_by_test_id('sheet-more').wait_for()
                    page.wait_for_timeout(300)
                if setup in ('video-download', 'video-downloads'):
                    page.get_by_test_id('video-more').click()
                    page.get_by_test_id('download').click()
                    page.get_by_test_id('downloaded').wait_for()
                    page.get_by_test_id('downloaded').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'video-downloads':
                    page.get_by_test_id('sheet-close').click()
                    page.get_by_test_id('video-leave').click()
                    page.get_by_test_id('downloads').wait_for()
                    page.get_by_test_id('watch-download-vid_V1').click()
                    page.wait_for_timeout(800)
                    page.get_by_test_id('downloads').scroll_into_view_if_needed()
                if setup == 'video-end':
                    for _ in range(3):
                        page.get_by_test_id('video-next').click()
                        page.wait_for_timeout(150)
                    page.get_by_test_id('video-end').wait_for()
                if setup in ('post-chosen', 'post-missing', 'post-music', 'post-captions', 'post-caption-start', 'post-saveable'):
                    with page.expect_file_chooser() as fc:
                        page.get_by_test_id('post-choose').click()
                    fc.value.set_files(os.path.join(HERE, 'fixtures', 'glint.webm'))
                    page.get_by_test_id('video-editor-as-is').click()
                    page.get_by_test_id('post-format').wait_for()
                    page.wait_for_timeout(300)
                if setup == 'post-music':
                    page.get_by_test_id('post-music').scroll_into_view_if_needed()
                    page.get_by_test_id('post-music').click()
                    page.wait_for_timeout(300)
                if setup == 'post-saveable':
                    page.get_by_test_id('post-saveable').scroll_into_view_if_needed()
                    page.get_by_test_id('post-saveable').click()
                    page.wait_for_timeout(300)
                if setup in ('mine-share', 'mine-shared'):
                    page.get_by_test_id('mine-share-vid_M2').click()
                    page.get_by_test_id('share-panel-vid_M2').wait_for()
                    page.get_by_test_id('share-go-vid_M2').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'mine-shared':
                    page.get_by_test_id('share-go-vid_M2').click()
                    page.get_by_test_id('share-note-vid_M2').wait_for(timeout=90000)
                    page.get_by_test_id('share-note-vid_M2').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'mine-save':
                    page.get_by_test_id('mine-saveable-vid_M2').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'post-caption-start':
                    page.get_by_test_id('post-captions').scroll_into_view_if_needed()
                    page.get_by_test_id('post-captions').click()
                    page.get_by_test_id('caption-editor').scroll_into_view_if_needed()
                    page.wait_for_timeout(500)
                if setup == 'post-captions':
                    page.get_by_test_id('post-captions').scroll_into_view_if_needed()
                    page.get_by_test_id('post-captions').click()
                    page.get_by_test_id('caption-draft').fill('Ẹ káàbọ̀ to my kitchen in Lagos, where the jollof is always smoky')
                    page.get_by_test_id('caption-add').click()
                    page.get_by_test_id('caption-line-0').wait_for()
                    page.get_by_test_id('caption-more-languages').click()
                    page.get_by_test_id('caption-second').get_by_role('radio').nth(1).click()
                    page.get_by_test_id('caption-second-0').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'post-missing':
                    page.get_by_test_id('post-send').click()
                    page.get_by_test_id('post-visibility-missing').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup == 'video-cant':
                    page.get_by_test_id('attach-xch_2').click()
                    page.get_by_test_id('video-xch_2').wait_for()
                    with page.expect_file_chooser() as fc:
                        page.get_by_test_id('video-xch_2').click()
                    fc.value.set_files(os.path.join(HERE, '..', '..', 'api', 'test', 'fixtures', 'clip.webm'))
                    page.get_by_test_id('video-editor-as-is').wait_for()
                    page.wait_for_timeout(300)
                if setup == 'video-save':
                    page.get_by_test_id('exchange-xch_3').get_by_test_id('save-video').scroll_into_view_if_needed()
                    page.get_by_test_id('exchange-xch_3').get_by_test_id('save-video').click()
                    page.get_by_text('Saved with the moving Yuhshi mark' if lang == 'en' else 'حُفظ مع علامة Yuhshi').wait_for(timeout=30000)
                    page.wait_for_timeout(200)
                if setup == 'video-added':
                    page.get_by_test_id('attach-xch_2').click()
                    page.get_by_test_id('video-xch_2').wait_for()
                    with page.expect_file_chooser() as fc:
                        page.get_by_test_id('video-xch_2').click()
                    fc.value.set_files(os.path.join(HERE, '..', '..', 'api', 'test', 'fixtures', 'clip.webm'))
                    # A WebM can't be edited in the browser: the editor says so and offers to send it as it is.
                    page.get_by_test_id('video-editor-as-is').click()
                    page.get_by_test_id('signed-new-xch_2').wait_for()
                    page.get_by_test_id('signed-new-xch_2').scroll_into_view_if_needed()
                    page.wait_for_timeout(300)
                if setup in ('turn-attach', 'turn-cards', 'turn-card-chosen'):
                    page.get_by_test_id('composer-xch_2').scroll_into_view_if_needed()
                    page.get_by_test_id('cards-xch_2' if setup != 'turn-attach' else 'attach-xch_2').click()
                    page.get_by_test_id('cards-sheet-xch_2' if setup != 'turn-attach' else 'attach-sheet-xch_2').wait_for()
                    page.wait_for_timeout(500)
                if setup == 'turn-card-chosen':
                    page.get_by_test_id('card-what-does-that-mean').click()
                    page.get_by_test_id('chip-card-xch_2').wait_for()
                    page.get_by_test_id('turn-send-xch_2').scroll_into_view_if_needed()
                    page.wait_for_timeout(500)
                if setup == 'turn-empty':
                    page.get_by_test_id('turn-send-xch_2').click()
                    page.wait_for_timeout(200)
                if setup == 'jump-dark':
                    page.keyboard.press('Control+k')
                    page.wait_for_timeout(300)
                    page.get_by_test_id('jump-query').fill('dark')
                    page.get_by_text('Appearance' if lang == 'en' else 'المظهر').first.wait_for()
                    page.wait_for_timeout(200)
                if setup in ('jump', 'jump-none'):
                    page.keyboard.press('Control+k')
                    page.wait_for_timeout(300)
                    page.get_by_test_id('jump-query').fill('se' if setup == 'jump' else 'zzzz')
                    page.wait_for_timeout(200)
                if setup == 'counter':
                    page.get_by_test_id('counter-dcs_5').click()
                    page.wait_for_timeout(200)
                if setup == 'age-start':
                    page.get_by_test_id('age-start').click()
                    page.wait_for_timeout(300)
                if setup == 'age-on-device':
                    page.get_by_role('radio').first.click()
                    page.get_by_test_id('age-start').click()
                    page.wait_for_timeout(500)
                if setup == 'language':
                    page.get_by_test_id('signin-language-row').click()
                    page.wait_for_timeout(500)
                problems = page.evaluate(CHECK)
                tag = f'{name}-{width}-{scheme}-{lang}' + (f'-x{zoom}' if zoom != 1 else '')
                page.screenshot(path=os.path.join(OUT, tag + '.png'), full_page=False)
                errs = [e for e in errors if 'Failed to load resource' not in e]
                if problems or errs:
                    report.append({'state': tag, 'problems': problems, 'console': errs[:3]})
                ctx.close()

        # Keyboard only: every control on the sign-in screen is reachable and shows focus.
        ctx = browser.new_context(viewport={'width': 390, 'height': 800})
        page = ctx.new_page()
        page.route('**/v1/**', FakeApi(signed_in=False).handle)
        page.goto(base + '/signin')
        page.wait_for_timeout(900)
        seen = []
        for _ in range(14):
            page.keyboard.press('Tab')
            seen.append(page.evaluate("() => { const a = document.activeElement; const o = getComputedStyle(a); return (a.getAttribute('aria-label') || a.textContent || a.tagName).trim().slice(0, 30) + (o.outlineStyle !== 'none' || o.boxShadow !== 'none' ? '' : ' [no focus ring]'); }"))
        report.append({'keyboard-signin': seen})
        ctx.close()
        browser.close()
    httpd.shutdown()
    with open(os.path.join(OUT, 'report.json'), 'w') as f:
        json.dump(report, f, indent=1, ensure_ascii=False)
    print(json.dumps(report, indent=1, ensure_ascii=False))


run()

if __name__ == '__main__' and os.environ.get('L20_CI'):
    failing = [r for r in json.load(open(os.path.join(OUT, 'report.json'))) if 'state' in r]
    for f in failing:
        print('L20 problem:', f)
    sys.exit(1 if failing else 0)
