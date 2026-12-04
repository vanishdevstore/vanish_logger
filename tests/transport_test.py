"""Execute the real transport under Lua 5.4 with FiveM natives stubbed.
Requires lupa; only Cfx compound assignments are expanded for stock Lua.
"""
import json
import re
import unittest
from pathlib import Path
from lupa import LuaRuntime

ROOT = Path(__file__).resolve().parents[1]

def ordinary_lua(source):
    return re.sub(r'(?m)^(\s*)([\w.]+)\s*([+-])=\s*(.*)$', r'\1\2 = \2 \3 (\4)', source)

def replay(lines):
    """The record semantics of server/store.js, applied to a list of lines."""
    live, flight, dropped = {}, None, 0
    for line in lines:
        if line == 'R':
            live, flight, dropped = {}, None, 0
        elif line.startswith('E '):
            _, event_id, payload = line.split(' ', 2)
            live[event_id] = payload
        elif line.startswith('D '):
            for event_id in line[2:].split(' '):
                live.pop(event_id, None)
                if flight and event_id in flight['ids']: flight = None
        elif line.startswith('B '):
            _, ids, body = line.split(' ', 2)
            flight = {'ids': ids.split(','), 'body': body}
        elif line.startswith('U '):
            dropped = int(line[2:])
    if flight and not all(event_id in live for event_id in flight['ids']): flight = None
    return live, flight, dropped

class FakeJournal:
    """Stands in for store.js. disk['lines'] survives a restart."""
    def __init__(self, lua, disk):
        self.lua, self.disk = lua, disk
        disk.setdefault('lines', [])
        self.appends, self.takes, self.closes = [], [], []
        self.loading = False
        self.fail = False
    def open(self, *_):
        live, flight, dropped = replay(self.disk['lines'])
        flight_ids = set(flight['ids']) if flight else set()
        self.restored = [[i, p] for i, p in live.items() if i not in flight_ids]
        self.meta = {'flight': flight, 'dropped': dropped}
    def append(self, _, chunk):
        if self.fail: raise RuntimeError('store.js is not running')
        self.appends.append(chunk)
        self.disk['lines'].extend(chunk.split('\n'))
    def take(self, _, limit):
        if self.loading: return self.lua.table_from({'state': 'loading'})
        events, self.restored = self.restored[:int(limit)], self.restored[int(limit):]
        self.takes.append(len(events))
        reply = {'state': 'ready', 'events': events, 'done': not self.restored}
        if self.meta is not None:
            reply.update({k: v for k, v in self.meta.items() if v is not None})
            self.meta = None
        return self.lua.table_from(reply, recursive=True)
    def close(self, _, chunk):
        self.closes.append(chunk)
        if chunk: self.disk['lines'].extend(chunk.split('\n'))
        return self.lua.table_from({'ok': True})
    def status(self, *_):
        return self.lua.table_from({'phase': 'ready'})

class Runtime:
    def __init__(self, disk, max_queue=None, persistence=True, restore=True, signing_secret=None):
        self.lua = LuaRuntime(unpack_returned_tuples=True)
        self.disk = disk
        self.requests = []
        self.request_details = []
        self.timers = []
        self.journal = FakeJournal(self.lua, disk)
        def plain(value):
            if hasattr(value, 'items'):
                data = {k: plain(v) for k, v in value.items()}
                if data and all(isinstance(k, int) for k in data):
                    return [data[k] for k in sorted(data)]
                return data
            return value
        g = self.lua.globals()
        g.py_encode = lambda value: json.dumps(plain(value), separators=(',', ':'))
        g.py_decode = lambda value: self.lua.table_from(json.loads(value), recursive=True)
        def http(endpoint, callback, method, body, headers, options):
            self.requests.append((body, callback))
            self.request_details.append((endpoint, plain(headers), plain(options)))
        g.py_http = http
        g.py_timer = lambda delay, callback: self.timers.append(callback)
        g.signing_secret = signing_secret
        self.lua.execute('''
            json={encode=function(v) return py_encode(v) end,decode=function(v) return py_decode(v) end}
            function GetGameTimer() return 100000 end
            function GetCurrentResourceName() return 'test' end
            function GetConvar(name, default)
                if name=='vanishlogs_endpoint' then return 'https://logs.example.com' end
                if name=='vanishlogs_key' then return 'plog_prefix_secret' end
                if name=='vanishlogs_signing_secret' and signing_secret then return signing_secret end
                return default
            end
            signCalls={}
            function GetResourceMetadata() return '1.0.0' end
            local counter=0
            function NewId() counter=counter+1 return ('%032d'):format(counter) end
            function UtcNow() return '2026-09-05T00:00:00Z' end
            function ValidText(v) return v end
            function Warn(...) end function Debug(...) end function LogError(...) end
            function CreateThread(fn) end function Wait(ms) end
            PerformHttpRequest=py_http SetTimeout=py_timer
            exports={test={
                SignLogBatch=function(_,key) signCalls[#signCalls+1]='v1 '..key return {} end,
                SignLogBatchV2=function(_,key,secret)
                    signCalls[#signCalls+1]='v2 '..key..' '..secret
                    return {['X-Vanishlogs-Key-Id']='prefix',['X-Vanishlogs-Signature']='v2=stub'}
                end}}
        ''')
        store = g.exports.test
        store.OpenJournal = self.journal.open
        store.AppendJournal = self.journal.append
        store.TakeRestoredLogs = self.journal.take
        store.CloseJournal = self.journal.close
        store.JournalStatus = self.journal.status
        self.lua.execute((ROOT/'config.lua').read_text())
        g.Config.batch.maxEvents = 10
        g.Config.persistence = persistence
        if max_queue is not None: g.Config.batch.maxQueue = max_queue
        self.lua.execute((ROOT/'server/limits.lua').read_text())
        for filename in ['queue.lua', 'transport.lua']:
            self.lua.execute(ordinary_lua((ROOT/'server'/filename).read_text()))
        self.lua.execute('t=Transport.new(); t:Start()')
        self.t = g.t
        if restore: self.restore()
    def restore(self):
        self.lua.execute("while t.restoring and t:RestoreStep() ~= 'loading' do end")
    def event(self, name='stable'):
        self.lua.globals().event_id = name
        self.lua.execute("t:Enqueue({id=event_id,occurredAt='2026-09-05T00:00:00Z',category='system',action='test'})")
    def flush(self): self.lua.execute('t:Flush(true)')
    def sign_calls(self):
        calls = self.lua.globals().signCalls
        return [calls[i] for i in range(1, len(calls) + 1)]
    def persist(self): self.lua.execute('t:WriteJournal()')
    def stop(self): self.lua.execute('t:Stop()')
    def queued_ids(self):
        return [json.loads(payload)['id'] for payload in replay(self.disk['lines'])[0].values()]

ACCEPTED_ONE = '{"accepted":1,"duplicates":0,"rejected":0}'

class DeliveryTests(unittest.TestCase):
    def endpoint_runtime(self, endpoint, allow_local=False):
        runtime = Runtime({})
        runtime.lua.globals().test_endpoint = endpoint
        runtime.lua.globals().Config.allowLocalHttp = allow_local
        runtime.lua.execute('''
            function GetConvar(name, default)
                if name == 'vanishlogs_endpoint' then return test_endpoint end
                if name == 'vanishlogs_key' then return 'plog_prefix_secret' end
                return default
            end
        ''')
        runtime.event()
        runtime.flush()
        return runtime

    def test_https_sends_credentials_without_following_redirects(self):
        runtime = self.endpoint_runtime(' https://logs.example.com/prefix/ ')
        endpoint, headers, options = runtime.request_details[0]
        self.assertEqual(endpoint, 'https://logs.example.com/prefix/ingest/v1/events')
        self.assertEqual(headers['Authorization'], 'Bearer plog_prefix_secret')
        self.assertIs(options['followLocation'], False)
        runtime.requests[0][1](302, '')
        self.assertIsNotNone(runtime.t.inFlight)
        self.assertEqual(len(runtime.requests), 1)

    def test_without_a_signing_secret_the_bearer_key_is_sent_and_signed_v1(self):
        runtime = Runtime({}); runtime.event(); runtime.flush()
        _, headers, _ = runtime.request_details[0]
        self.assertEqual(headers['Authorization'], 'Bearer plog_prefix_secret')
        self.assertNotIn('X-Vanishlogs-Key-Id', headers)
        self.assertEqual(runtime.sign_calls(), ['v1 plog_prefix_secret'])
        self.assertEqual(runtime.t.Status(runtime.t).protocol, 'v1')

    def test_a_signing_secret_sends_v2_headers_and_never_the_bearer_key(self):
        runtime = Runtime({}, signing_secret=' vlsig_abc_def \n'); runtime.event(); runtime.flush()
        _, headers, _ = runtime.request_details[0]
        self.assertNotIn('Authorization', headers)
        self.assertNotIn('plog_prefix_secret', json.dumps(headers))
        self.assertEqual(headers['X-Vanishlogs-Key-Id'], 'prefix')
        self.assertEqual(headers['X-Vanishlogs-Signature'], 'v2=stub')
        self.assertEqual(headers['Content-Type'], 'application/json')
        self.assertEqual(runtime.sign_calls(), ['v2 plog_prefix_secret vlsig_abc_def'])
        self.assertEqual(runtime.t.Status(runtime.t).protocol, 'v2')

    def test_v2_is_signed_even_with_signRequests_off(self):
        runtime = Runtime({}, signing_secret='vlsig_abc')
        runtime.lua.globals().Config.signRequests = False
        runtime.event(); runtime.flush()
        self.assertEqual(runtime.sign_calls(), ['v2 plog_prefix_secret vlsig_abc'])
        self.assertNotIn('Authorization', runtime.request_details[0][1])

    def test_v1_unsigned_when_signRequests_off_and_no_signing_secret(self):
        runtime = Runtime({})
        runtime.lua.globals().Config.signRequests = False
        runtime.event(); runtime.flush()
        self.assertEqual(runtime.sign_calls(), [])
        self.assertEqual(runtime.request_details[0][1]['Authorization'], 'Bearer plog_prefix_secret')

    def test_a_signing_secret_set_later_applies_on_the_next_send(self):
        runtime = Runtime({}); runtime.event(); runtime.flush()
        runtime.requests[0][1](503, 'unavailable')
        runtime.lua.globals().signing_secret = 'vlsig_abc'
        runtime.flush()
        self.assertNotIn('Authorization', runtime.request_details[1][1])
        self.assertEqual(runtime.requests[0][0], runtime.requests[1][0])

    def test_v2_signing_failure_sends_nothing_and_retries(self):
        runtime = Runtime({}, signing_secret='vlsig_abc')
        runtime.lua.execute("exports.test.SignLogBatchV2=function() error('Invalid ingest key') end")
        runtime.event(); runtime.flush()
        self.assertEqual(runtime.requests, [])
        self.assertIsNotNone(runtime.t.inFlight)
        self.assertEqual(runtime.t.lastError, 'HTTP signing_unavailable')

    def test_http_is_refused_by_default_and_events_are_preserved(self):
        for endpoint in ('http://logs.example.com', 'http://127.0.0.1:8787', 'http://[::1]:8787'):
            with self.subTest(endpoint=endpoint):
                runtime = self.endpoint_runtime(endpoint)
                self.assertEqual(runtime.requests, [])
                self.assertEqual(runtime.t.queue.Size(runtime.t.queue), 1)
                runtime.persist()
                self.assertEqual(runtime.queued_ids(), ['stable'])
                runtime.lua.globals().Config.signRequests = False
                runtime.flush()
                self.assertEqual(runtime.requests, [])

    def test_local_http_requires_explicit_opt_in(self):
        for endpoint in ('http://127.0.0.1', 'http://127.0.0.1:8787', 'http://[::1]', 'http://[::1]:8787'):
            with self.subTest(endpoint=endpoint):
                self.assertEqual(len(self.endpoint_runtime(endpoint, allow_local=True).requests), 1)

    def test_local_http_opt_in_cannot_target_remote_or_ambiguous_urls(self):
        for endpoint in (
            'http://logs.example.com', 'http://192.168.1.1', 'http://localhost',
            'http://127.0.0.1.example.com', 'http://127.0.0.1@logs.example.com',
            'http://127.0.0.1:80@logs.example.com', 'http://[::1].example.com',
            'http://127.0.0.1\\@logs.example.com', 'http://2130706433',
            'https://user:password@logs.example.com', 'https://logs.example.com?key=value',
            'https://logs.example.com#fragment', 'https://logs.exa mple.com',
            'https://logs.example.com\n/path', 'ftp://127.0.0.1', 'https://',
        ):
            with self.subTest(endpoint=endpoint):
                self.assertEqual(self.endpoint_runtime(endpoint, allow_local=True).requests, [])

    def test_body_joins_the_queued_json_into_one_envelope(self):
        runtime = Runtime({})
        for name in ['one', 'two', 'three']: runtime.event(name)
        runtime.flush()
        body = json.loads(runtime.requests[0][0])
        self.assertEqual([event['id'] for event in body['events']], ['one', 'two', 'three'])
        self.assertEqual(body['v'], 1)
        self.assertEqual(body['seq'], 1)
        self.assertEqual(body['droppedSinceLast'], 0)

    def test_outage_then_restart_replays_exact_body(self):
        disk={}; first=Runtime(disk); first.event(); first.flush()
        body,callback=first.requests[0]; callback(503,'unavailable'); first.persist()
        second=Runtime(disk); self.assertEqual(second.t.recovered,1); second.flush()
        self.assertEqual(second.requests[0][0],body)
        second.requests[0][1](202,'{"accepted":0,"duplicates":1,"rejected":0}'); second.persist()
        third=Runtime(disk); self.assertEqual(third.t.recovered,0)

    def test_sent_and_rejected_batches_leave_the_journal(self):
        disk = {}
        runtime = Runtime(disk)
        runtime.event('sent'); runtime.flush()
        runtime.requests[0][1](202, ACCEPTED_ONE)
        runtime.event('rejected'); runtime.flush()
        runtime.requests[1][1](422, 'invalid')
        runtime.event('waiting'); runtime.persist()
        self.assertEqual(runtime.queued_ids(), ['waiting'])

    def test_journal_failure_still_sends_and_reports_the_storage_error(self):
        runtime = Runtime({}); runtime.journal.fail = True
        runtime.event(); runtime.persist(); runtime.flush()
        self.assertEqual(len(runtime.requests), 1)
        self.assertIsNotNone(runtime.t.Status(runtime.t).storageError)
        runtime.event('later'); runtime.persist()
        self.assertEqual(len(runtime.journal.appends), 0)

    def test_persistence_off_never_touches_storage(self):
        runtime = Runtime({}, persistence=False)
        runtime.event(); runtime.persist(); runtime.flush(); runtime.stop()
        self.assertEqual(runtime.disk['lines'], [])
        self.assertEqual(runtime.journal.appends + runtime.journal.closes, [])
        self.assertEqual(len(runtime.requests), 1)

    def test_an_outage_never_hands_storage_the_whole_queue(self):
        # A full queue during an outage used to be serialised and rewritten on
        # the server thread every 10 s: about 270 ms with 5000 events queued.
        runtime = Runtime({})
        runtime.lua.globals().Config.retry.baseDelay = 60000
        runtime.lua.execute('function GetGameTimer() return clock or 100000 end')
        for i in range(5000): runtime.event(f'backlog{i}')
        runtime.persist()
        runtime.flush(); runtime.requests[0][1](503, 'unavailable')
        before = len(runtime.journal.appends)
        for cycle in range(50):
            runtime.lua.globals().clock = 100000 + cycle * 2000
            for i in range(5): runtime.event(f'c{cycle}-{i}')
            runtime.lua.execute('t:Flush(false)')
            runtime.persist()
        chunks = runtime.journal.appends[before:]
        self.assertEqual(len(chunks), 50)
        self.assertLess(max(len(chunk) for chunk in chunks), 2000)
        self.assertEqual(runtime.t.queue.Size(runtime.t.queue), 5000)

    def test_a_burst_during_a_slow_request_journals_each_event_once(self):
        runtime = Runtime({})
        for i in range(10): runtime.event(f'warm{i}')
        self.assertTrue(runtime.t.sending)
        runtime.persist()
        for i in range(500): runtime.event(f'burst{i}')
        runtime.persist()
        lines = runtime.journal.appends[-1].split('\n')
        self.assertEqual(sum(line.startswith('E ') for line in lines), 500)
        self.assertFalse(any(line.startswith('B ') for line in lines))

    def test_timeout_retries_and_ignores_late_old_callback(self):
        runtime=Runtime({}); runtime.event(); runtime.flush()
        old=runtime.requests[0][1]; runtime.timers[0](); runtime.flush()
        self.assertEqual(len(runtime.requests),2)
        old(202,ACCEPTED_ONE)
        self.assertIsNotNone(runtime.t.inFlight)
        runtime.requests[1][1](202,'{"accepted":0,"duplicates":1,"rejected":0}')
        self.assertIsNone(runtime.t.inFlight)
    def test_invalid_success_receipt_is_not_acknowledged(self):
        runtime=Runtime({}); runtime.event(); runtime.flush(); runtime.requests[0][1](200,'html')
        self.assertIsNotNone(runtime.t.inFlight)
    def test_queue_overflow_is_bounded_counted_and_journaled(self):
        disk={}; runtime=Runtime(disk); runtime.lua.globals().Config.batch.maxQueue=2
        for name in ['one','two','three']: runtime.event(name)
        self.assertEqual(runtime.t.queue.Size(runtime.t.queue),2)
        self.assertEqual(runtime.t.totals.dropped,1)
        runtime.persist()
        self.assertEqual(runtime.queued_ids(),['two','three'])
        self.assertEqual(replay(disk['lines'])[2],1)

    def test_shutdown_saves_unsent_events(self):
        disk={}; runtime=Runtime(disk); runtime.event(); runtime.stop()
        restored=Runtime(disk); self.assertEqual(restored.t.recovered,1)

    def test_shutdown_saves_events_even_while_a_request_is_in_flight(self):
        disk = {}
        runtime = Runtime(disk)
        for i in range(10): runtime.event(f'warm{i}')
        runtime.event('late')
        runtime.stop()
        self.assertIn('late', runtime.journal.closes[-1])
        restored = Runtime(disk)
        self.assertEqual(restored.t.recovered, 11)

    def test_fractional_receipt_does_not_discard_the_batch(self):
        runtime=Runtime({}); runtime.event(); runtime.flush()
        runtime.requests[0][1](202,'{"accepted":0.5,"duplicates":0.5,"rejected":0}')
        self.assertIsNotNone(runtime.t.inFlight)
        self.assertEqual(runtime.t.totals.sent,0)

    def test_restore_is_taken_in_slices(self):
        disk = {}
        first = Runtime(disk)
        for i in range(1000): first.event(f'e{i}')
        first.persist()
        second = Runtime(disk)
        self.assertEqual(second.t.recovered, 1000)
        self.assertGreaterEqual(len(second.journal.takes), 4)
        self.assertLessEqual(max(second.journal.takes), 250)

    def test_nothing_is_sent_until_the_restore_finishes(self):
        disk = {}
        first = Runtime(disk); first.event('old'); first.persist()
        second = Runtime(disk, restore=False)
        second.journal.loading = True
        second.event('new'); second.flush()
        self.assertEqual(second.requests, [])
        second.journal.loading = False
        second.restore(); second.flush()
        body = json.loads(second.requests[0][0])
        self.assertEqual([event['id'] for event in body['events']], ['old', 'new'])

    def test_restored_queue_obeys_reduced_limit_and_reports_drops(self):
        disk={}; runtime=Runtime(disk)
        for name in ['one','two','three']: runtime.event(name)
        runtime.persist()
        restored=Runtime(disk,max_queue=2)
        self.assertEqual(restored.t.queue.Size(restored.t.queue),2)
        self.assertEqual(restored.t.totals.dropped,1)
        restored.flush()
        body=json.loads(restored.requests[0][0])
        self.assertEqual([event['id'] for event in body['events']],['two','three'])
        self.assertEqual(body['droppedSinceLast'],1)

class CharacterCacheTests(unittest.TestCase):
    def test_player_joining_drops_the_cached_character_of_a_recycled_id(self):
        lua = LuaRuntime(unpack_returned_tuples=True)
        lua.execute("""
            handlers = {}
            reads = 0
            source = 7
            function AddEventHandler(name, fn) handlers[name] = fn end
            function GetResourceState() return 'started' end
            function GetGameTimer() return 1000 end
            function GetPlayerName() return 'x' end
            local esx = { GetPlayerFromId = function(id)
                reads = reads + 1
                return { identifier = 'char' .. reads, source = id }
            end }
            exports = { es_extended = { getSharedObject = function() return esx end } }
        """)
        lua.execute((ROOT/'bridge/framework/esx.lua').read_text())
        self.assertEqual(lua.eval('GetCharacterInfo(7).identifier'), 'char1')
        self.assertEqual(lua.eval('GetCharacterInfo(7).identifier'), 'char1')
        self.assertEqual(lua.globals().reads, 1)
        lua.execute("handlers['playerJoining']()")
        self.assertEqual(lua.eval('GetCharacterInfo(7).identifier'), 'char2')
        self.assertEqual(lua.globals().reads, 2)

class PublicApiTests(unittest.TestCase):
    def api(self):
        lua = LuaRuntime(unpack_returned_tuples=True)
        lua.execute("""
            Config = { debug = false }
            registeredExports = {}
            function exports(name, fn) registeredExports[name] = fn end
            function GetCurrentResourceName() return 'vanish_logger' end
            function GetInvokingResource() return nil end
            function GetResourceMetadata() return '1.0.3' end
            function AddEventHandler(...) end
            function GetPlayerName(...) return nil end
            function NewId() return 'generated-id' end
            function UtcNow() return '2026-09-06T00:00:00Z' end
            function Debug(...) end
            function GetResourceState() return 'missing' end
            function GetGameTimer() return clock or 0 end function CreateThread() end function Wait() end
        """)
        lua.execute((ROOT/'server/limits.lua').read_text())
        lua.execute(ordinary_lua((ROOT/'server/util.lua').read_text()))
        lua.execute((ROOT/'bridge/framework/esx.lua').read_text())
        lua.execute(ordinary_lua((ROOT/'server/shaping.lua').read_text()))
        lua.execute((ROOT/'server/api.lua').read_text())
        lua.execute('SetTransport({Enqueue=function(_, payload) lastPayload=payload; return true end})')
        return lua

    def test_malformed_containers_are_rejected_by_every_logging_export(self):
        for field in ('context', 'data'):
            for value in ('invalid', 42, False):
                for name in ('Log', 'LogTo', 'LogInventory'):
                    with self.subTest(field=field, value=value, export=name):
                        lua = self.api()
                        event = lua.table_from({'category': 'inventory', 'action': 'test', field: value})
                        fn = lua.globals().registeredExports[name]
                        args = (event,) if name == 'Log' else ('test', event)
                        if name == 'LogTo': args = ('custom.events', 'test', event)
                        self.assertFalse(fn(*args))
                        self.assertIsNone(lua.globals().lastPayload)

    def test_export_wrappers_reject_non_table_events(self):
        lua = self.api()
        for value in ('invalid', 42, False):
            self.assertFalse(lua.globals().registeredExports.Log(value))
            self.assertFalse(lua.globals().registeredExports.LogTo('custom.events', 'test', value))
            self.assertFalse(lua.globals().registeredExports.LogInventory('test', value))

    def test_valid_wrappers_and_context_still_work(self):
        lua = self.api()
        event = lua.table_from({'context': {'custom': 'kept'}, 'data': {'quantity': 1}}, recursive=True)
        self.assertTrue(lua.globals().registeredExports.LogTo('custom.events', 'test', event))
        self.assertEqual(lua.globals().lastPayload.context.custom, 'kept')
        self.assertEqual(lua.globals().lastPayload.context.resource, 'vanish_logger')
        self.assertIsNone(event.context.resource)
        self.assertEqual(lua.globals().lastPayload.data.quantity, 1)
        self.assertTrue(lua.globals().registeredExports.LogInventory('test', None))
        self.assertTrue(lua.globals().registeredExports.LogTo('custom.events', 'test', None))

    def test_invalid_destinations_and_actions_are_rejected(self):
        lua = self.api()
        for value in ('', 42, False):
            self.assertFalse(lua.globals().registeredExports.LogTo(value, 'test', None))
            self.assertFalse(lua.globals().registeredExports.LogInventory(value, None))
        self.assertFalse(lua.globals().LogEvent(lua.table_from({'category': 'inventory', 'action': 'test', 'channel': False})))

    def test_every_platform_category_is_accepted(self):
        # A category with no shipped collector is still a category a server's
        # own scripts may log to; refusing it here is what used to silently
        # swallow those events.
        lua = self.api()
        for category in ['inventory', 'money', 'player', 'vehicle',
                         'property', 'staff', 'security', 'system']:
            with self.subTest(category=category):
                self.assertTrue(lua.globals().LogEvent(
                    lua.table_from({'category': category, 'action': 'test'})))

    def test_unknown_category_is_refused_without_a_round_trip(self):
        lua = self.api()
        self.assertFalse(lua.globals().LogEvent(
            lua.table_from({'category': 'not_a_category', 'action': 'test'})))

    def test_action_and_a_destination_are_both_required(self):
        lua = self.api()
        self.assertFalse(lua.globals().LogEvent(lua.table_from({'category': 'system'})))
        self.assertFalse(lua.globals().LogEvent(lua.table_from({'action': 'orphan'})))

    def test_a_dashboard_channel_needs_no_category(self):
        lua = self.api()
        self.assertTrue(lua.globals().LogEvent(
            lua.table_from({'channel': 'drugs.sales', 'action': 'sold'})))
        self.assertEqual(lua.globals().lastPayload['channel'], 'drugs.sales')
        self.assertIsNone(lua.globals().lastPayload['category'])

    def test_display_titles_become_snake_case_actions(self):
        # Vendor webhook funnels only carry a title; the API refuses anything
        # that is not snake_case, which would silently drop the event.
        lua = self.api()
        log_to = lua.globals().registeredExports.LogTo
        self.assertTrue(log_to('vehicle.dealerships', 'New Vehicle Purchase', None))
        self.assertEqual(lua.globals().lastPayload.action, 'new_vehicle_purchase')
        self.assertTrue(log_to('crime.fraud', '📌 [Card Sold] ', None))
        self.assertEqual(lua.globals().lastPayload.action, 'card_sold')
        self.assertFalse(log_to('crime.fraud', '!!!', None))

    def test_vendor_severities_are_mapped_and_unknown_ones_dropped(self):
        lua = self.api()
        for given, expected in (('success', 'info'), ('danger', 'warning'), ('ERROR', 'warning'),
                                ('critical', 'critical'), ('purple', None)):
            with self.subTest(severity=given):
                event = lua.table_from({'category': 'system', 'action': 'test', 'severity': given})
                self.assertTrue(lua.globals().LogEvent(event))
                self.assertEqual(lua.globals().lastPayload.severity, expected)

    def test_webhook_fields_are_flattened_into_data(self):
        lua = self.api()
        event = lua.table_from({
            'data': {'plate': 'KEPT'},
            'fields': [
                {'name': 'Amount Paid', 'value': '**$1,250**'},
                {'key': 'Plate', 'value': 'AB 123'},
                {'name': 'Seller Name', 'value': '-'},
            ],
        }, recursive=True)
        self.assertTrue(lua.globals().registeredExports.LogTo('vehicle.dealerships', 'purchase', event))
        data = lua.globals().lastPayload.data
        self.assertEqual(data.amount_paid, 1250)
        self.assertEqual(data.amount, 1250)
        self.assertEqual(data.plate, 'KEPT')
        self.assertEqual(data.seller_name, '-')

    def test_parties_resolve_from_the_shapes_vendor_scripts_pass(self):
        lua = self.api()
        cases = (
            (0, {'name': 'Console'}),
            ('AdminAccount', {'name': 'AdminAccount'}),
            ('char1:abc', {'identifier': 'char1:abc', 'characterId': 'char1:abc'}),
            ('license:xyz', {'license': 'license:xyz'}),
        )
        for actor, expected in cases:
            with self.subTest(actor=actor):
                event = lua.table_from({'category': 'staff', 'action': 'test', 'actor': actor})
                self.assertTrue(lua.globals().LogEvent(event))
                party = lua.globals().lastPayload.actor
                self.assertEqual({k: party[k] for k in party}, expected)

    def test_admin_commands_map_to_staff_actions(self):
        lua = self.api()
        log_command = lua.globals().registeredExports.LogCommand
        self.assertTrue(log_command(0, 'setgroup', '12 admin', None))
        payload = lua.globals().lastPayload
        self.assertEqual(payload.category, 'staff')
        self.assertEqual(payload.action, 'permission_changed')
        self.assertEqual(payload.data.command, '/setgroup 12 admin')
        self.assertTrue(log_command(0, 'clearinv', lua.table_from(['7']), None))
        self.assertEqual(lua.globals().lastPayload.action, 'command_executed')
        self.assertEqual(lua.globals().lastPayload.data.command, '/clearinv 7')
        self.assertFalse(log_command(0, '', None, None))

if __name__ == '__main__': unittest.main()
