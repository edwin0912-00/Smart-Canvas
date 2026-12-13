import json, tempfile, subprocess, sys, unittest
from pathlib import Path

class IngestTest(unittest.TestCase):
    def test_graph(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, dst = Path(tmp)/"page.html", Path(tmp)/"board.json"
            src.write_text('const D = {"nodes":[{"id":"a"},{"id":"b"}],"edges":[{"a":"a","b":"b"}]};\n')
            subprocess.run([sys.executable,"ingest/from_canvas40.py",src,dst],check=True)
            data=json.loads(dst.read_text())
            self.assertEqual(len(data["nodes"]),2)
            self.assertEqual(data["edges"],[{"from":"a","to":"b","why":""}])
