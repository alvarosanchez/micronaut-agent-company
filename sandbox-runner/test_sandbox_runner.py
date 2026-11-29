"""Unit tests for the build sandbox runner: auth, validation, queue, waiting, restart, result parsing."""
import io, json, tarfile, tempfile, threading, time, unittest, urllib.request, urllib.error
from http.server import ThreadingHTTPServer
import sandbox_runner as sr

class Fake:
    def __init__(self): self.calls=[]; self.gate=threading.Event()
    def run(self, run_id, spec, log, deadline):
        self.calls.append(spec); log.extend(f"line {i}" for i in range(1000)); self.gate.wait(5)
        return ("failed", 1, [{"test":"a.B.c","message":"x"}]) if "fail" in spec["tasks"] else ("passed",0,[])

TOKEN="t"*40
class T(unittest.TestCase):
    def setUp(self):
        self.d=tempfile.mkdtemp(); cfg=dict(sr.CONFIG, state_dir=self.d, max_queued=2)
        self.fake=Fake(); self.r=sr.Runner(cfg,self.fake)
        threading.Thread(target=self.r.worker,daemon=True).start()
        self.s=ThreadingHTTPServer(("127.0.0.1",0),sr.make_handler(self.r,TOKEN)); threading.Thread(target=self.s.serve_forever,daemon=True).start()
        self.u=f"http://127.0.0.1:{self.s.server_address[1]}"
    def tearDown(self): self.fake.gate.set(); self.s.shutdown()
    def req(self,m,p,body=None,tok=TOKEN):
        r=urllib.request.Request(self.u+p,method=m,data=json.dumps(body).encode() if body is not None else None,headers={"Authorization":"Bearer "+tok,"Content-Type":"application/json"})
        try: x=urllib.request.urlopen(r); return x.status,json.loads(x.read())
        except urllib.error.HTTPError as e: return e.code,json.loads(e.read())
    good={"repository":"micronaut-projects/micronaut-serialization","ref":"a"*40,"tasks":["test"],"tests":["io.micronaut.Foo*"]}
    def test_auth(self):
        self.assertEqual(self.req("POST","/runs",self.good,tok="bad")[0],401)
        self.assertEqual(self.req("GET","/runs/abcdefgh1234",tok="bad")[0],401)
        self.assertEqual(self.req("GET","/other")[0],404)
    def test_validation(self):
        bad=[dict(self.good,repository="other/x"),dict(self.good,repository="micronaut-projects/../x"),dict(self.good,ref="main"),
             dict(self.good,tasks=[]),dict(self.good,tasks=["a b"]),dict(self.good,tasks=["--init-script"]),dict(self.good,tasks=["t"]*9),
             dict(self.good,tests=["a;b"]),dict(self.good,tests=["-x"]),dict(self.good,extra=1),dict(self.good,tasks="test")]
        for b in bad: self.assertEqual(self.req("POST","/runs",b)[0],400,b)
    def test_flow_queue_wait(self):
        c,b=self.req("POST","/runs",self.good); self.assertEqual(c,202); rid=b["runId"]
        time.sleep(0.2)
        ids=[self.req("POST","/runs",dict(self.good,tasks=["fail"]))[1].get("runId") for _ in range(2)]
        self.assertEqual(self.req("POST","/runs",self.good)[0],429)
        c,rec=self.req("GET",f"/runs/{rid}?wait=0"); self.assertEqual(rec["status"],"running")
        self.fake.gate.set()
        c,rec=self.req("GET",f"/runs/{rid}?wait=10"); self.assertEqual(rec["status"],"passed"); self.assertEqual(rec["exitCode"],0)
        self.assertEqual(len(rec["logTail"].splitlines()),300); self.assertEqual(set(rec),{"runId","status","exitCode","durationSec","failedTests","logTail"})
        c,rec=self.req("GET",f"/runs/{ids[1]}?wait=10"); self.assertEqual(rec["status"],"failed"); self.assertEqual(rec["failedTests"][0]["test"],"a.B.c")
        self.assertEqual(self.fake.calls[0]["tests"],["io.micronaut.Foo*"])
        self.assertEqual(self.req("GET","/runs/nonexistent123")[0],404)
    def test_restart_marks_unfinished(self):
        rid=self.r.submit(self.good); time.sleep(0.2)
        r2=sr.Runner(dict(sr.CONFIG,state_dir=self.d),self.fake); self.assertEqual(r2.get(rid,0)["status"],"error")
    def test_parse_results(self):
        x=b'<testsuite><testcase classname="a.B" name="ok"/><testcase classname="a.B" name="bad"><failure message="boom">trace</failure></testcase><testcase classname="a.C" name="e"><error>oops</error></testcase></testsuite>'
        buf=io.BytesIO()
        with tarfile.open(fileobj=buf,mode="w") as t:
            i=tarfile.TarInfo("./m/build/test-results/test/TEST-a.xml"); i.size=len(x); t.addfile(i,io.BytesIO(x))
            l=tarfile.TarInfo("./evil.xml"); l.type=tarfile.SYMTYPE; l.linkname="/etc/passwd"; t.addfile(l)
        self.assertEqual(sr.parse_test_results(buf.getvalue()),[{"test":"a.B.bad","message":"boom"},{"test":"a.C.e","message":"oops"}])
        self.assertEqual(sr.parse_test_results(b"garbage"),[])
    def test_wrapper_properties(self):
        good = "distributionUrl=https\\://services.gradle.org/distributions/gradle-9.7.1-bin.zip\ndistributionSha256Sum=" + "A" * 64
        self.assertEqual(sr.parse_wrapper_properties(good),
                         ("https://services.gradle.org/distributions/gradle-9.7.1-bin.zip", "gradle-9.7.1-bin.zip", "a" * 64))
        self.assertEqual(sr.parse_wrapper_properties("distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14-all.zip")[2], None)
        for bad in ("distributionUrl=https\\://evil.example/distributions/gradle-9.7.1-bin.zip",
                    "distributionUrl=https\\://services.gradle.org/distributions/../x/gradle-9-bin.zip",
                    "distributionUrl=http\\://services.gradle.org/distributions/gradle-9.7.1-bin.zip",
                    "distributionUrl=https\\://services.gradle.org/distributions/gradle-9.7.1-bin.zip\ndistributionSha256Sum=nope",
                    "# nothing"):
            self.assertIsNone(sr.parse_wrapper_properties(bad), bad)
    def test_classify(self):
        self.assertEqual(sr.classify(0, ["BUILD SUCCESSFUL"]), "passed")
        self.assertEqual(sr.classify(1, ["> Task :test FAILED", "BUILD FAILED in 9s"]), "failed")
        self.assertEqual(sr.classify(1, ["FAILURE: Build failed with an exception.", "* What went wrong:"]), "failed")
        lines = ["Downloading https://services.gradle.org/distributions/gradle-9.7.1-bin.zip",
                 "Exception in thread \"main\" javax.net.ssl.SSLHandshakeException: PKIX path building failed"]
        self.assertEqual(sr.classify(1, lines), "error")
        self.assertIn("infrastructure error", lines[-1])

    def test_args(self):
        self.assertEqual(sr.gradle_args(["test"],["A","B"]),["test","--tests","A","--tests","B","--no-daemon","--console=plain"])
if __name__ == "__main__":
    unittest.main(verbosity=1)
