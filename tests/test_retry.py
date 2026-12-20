import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('runner', Path(__file__).parents[1] / 'scripts/runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

class RetrySafety(unittest.TestCase):
    def run_case(self, call, retry=True):
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            data = runner._data_dir(home)
            data.mkdir(parents=True)
            msg = {'id':'abc', 'session_id':'local-test', 'text':'do something', 'status':'sending', 'attempts':0, 'retry':retry, 'max_attempts':4}
            (data/'abc.json').write_text(json.dumps(msg))
            with patch.object(runner, '_home', return_value=home), patch.object(runner, '_hermes_argv', return_value=['hermes']), patch.object(runner.subprocess, 'Popen', side_effect=call), patch.object(runner, '_schedule_retry', return_value='job') as schedule:
                runner.deliver('abc', home)
                return json.loads((data/'abc.json').read_text()), schedule.call_count

    def test_partial_timeout_is_ambiguous_never_retried(self):
        def partial(*args, **kwargs):
            kwargs['stdout'].write('Tool action completed. HTTP 429 timeout\n')
            kwargs['stdout'].flush()
            return unittest.mock.Mock(wait=lambda: 1)
        result, calls = self.run_case(partial)
        self.assertEqual(result['status'], 'uncertain')
        self.assertEqual(calls, 0)

    def test_process_spawn_refusal_is_retryable_only_when_opted_in(self):
        def refuse(*args, **kwargs):
            raise BlockingIOError(11, 'Resource temporarily unavailable')
        result, calls = self.run_case(refuse)
        self.assertEqual(result['status'], 'retrying')
        self.assertEqual(calls, 1)
        result, calls = self.run_case(refuse, retry=False)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(calls, 0)

    def test_success_is_sent(self):
        result, calls = self.run_case(lambda *a, **k: unittest.mock.Mock(wait=lambda: 0))
        self.assertEqual(result['status'], 'sent')
        self.assertEqual(calls, 0)

if __name__ == '__main__': unittest.main()
