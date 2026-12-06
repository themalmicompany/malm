"""Kill only the owned coordinator after saved output is durable and SQL commit is blocked."""

import json
import re
import sys
import uuid
from pathlib import Path

from infra.local.kubernetes.__main__ import LOCAL, NODES, guest


def operate(path, operation, scope):
    path = Path(path).resolve()
    assert path.parent == LOCAL and re.fullmatch(
        r"downloads-[a-f0-9-]{36}-saved-fault.json", path.name
    )
    control = json.loads(path.read_text())
    identity = str(uuid.UUID(control["identity"]))
    assert control["root"] == f"/var/lib/malm-k3s/prep/{identity}"
    assert control["unit"] == f"malm-controller-portable-{identity}-saved"
    assert (
        control["backend"]
        == "/opt/malm/controller-rehearsal/releases/" + control["backend_sha256"]
    )
    assert operation in (
        "kill",
        "restart",
        "inspect",
        "pause",
        "resume",
        "inspect-cancelled",
    )
    assert set(scope) == {
        "org_id",
        "evaluation_id",
        "execution_id",
        "request_id",
        "controller_id",
        "action_revision",
    }
    assert scope["controller_id"] == identity and type(scope["action_revision"]) is int
    for name in (
        "org_id",
        "evaluation_id",
        "execution_id",
        "request_id",
        "controller_id",
    ):
        uuid.UUID(scope[name])
    request = {"control": control, "scope": scope, "operation": operation}
    result = guest(
        NODES[0],
        "python3",
        "-c",
        r"""import hashlib,json,pathlib,subprocess,sys,time
r=json.load(sys.stdin);c=r['control'];scope=r['scope'];root=pathlib.Path(c['root']);unit=c['unit']
assert json.loads((root/'owner.json').read_text())=={'protocol':'malm_controller_state_v1','controller_id':c['identity']}
def show(name,prop):
 return subprocess.run(['systemctl','show',name,'--property='+prop,'--value'],check=True,capture_output=True,text=True).stdout.strip()
def pid():
 value=int(show(unit,'MainPID'));assert value>1
 assert (pathlib.Path('/proc')/str(value)/'cmdline').read_bytes().split(b'\0')[:2]==[b'/usr/local/bin/node',(c['backend']+'/dist/evals/executions/controller/main.js').encode()]
 return value
if r['operation'] in ('pause','resume'):
 original=pid();assert show(unit,'ActiveState')=='active'
 subprocess.run(['systemctl','kill','--kill-whom=main','--signal='+('SIGSTOP' if r['operation']=='pause' else 'SIGCONT'),unit],check=True,capture_output=True)
 deadline=time.monotonic()+5
 while True:
  status=(pathlib.Path('/proc')/str(original)/'status').read_text()
  stopped=any(line.startswith('State:') and line.split()[1]=='T' for line in status.splitlines())
  if stopped==(r['operation']=='pause'): break
  assert time.monotonic()<deadline;time.sleep(.01)
 print(json.dumps({'pid':original,'paused':stopped}));sys.exit()
if r['operation']=='restart':
 assert show(unit,'ActiveState')=='failed' and show(unit,'MainPID')=='0'
 assert c['backend']+'/dist/evals/executions/controller/main.js' in show(unit,'ExecStart')
 subprocess.run(['systemctl','start',unit],check=True,capture_output=True)
 print(json.dumps({'restarted_pid':pid()}));sys.exit()
digest=hashlib.sha256(json.dumps(scope,sort_keys=True,separators=(',',':')).encode()).hexdigest()[:32]
saved=root/'saved'/digest
if r['operation']=='inspect-cancelled':
 assert not list(saved.glob('*/grade-requested.json')) and not list(saved.glob('*/launch-requested.json')) and not list(saved.glob('*/grade-exit-*.json')) and not list(saved.glob('*/runtime/saved-grading.json'))
 grader='malm-saved-grade-'+digest
 assert show(grader,'MainPID')=='0' and show(grader,'ActiveState') not in ('active','activating','deactivating','reloading')
 print(json.dumps({'launch_markers':0,'grading_exits':0,'saved_output':False,'grader_stopped':True}));sys.exit()
deadline=time.monotonic()+60
while True:
 files=list(saved.glob('*/grade-verified.json'))
 if len(files)==1: break
 assert len(files)==0 and time.monotonic()<deadline,'Saved output did not become durable; preserve the original action.'
 time.sleep(.1)
verified=files[0];data=json.loads(verified.read_bytes());head=data['head'];trial=verified.parent
assert data['scope']==scope and all(head[k]==v for k,v in scope.items())
assert head['checkpoint']['sha256']==hashlib.sha256((trial/'runtime/saved-grading.json').read_bytes()).hexdigest()
exits=list(trial.glob('grade-exit-*.json'));assert len(exits)==1 and json.loads(exits[0].read_bytes())['code']==0
grader='malm-saved-grade-'+digest
assert show(grader,'ActiveState') not in ('active','activating','deactivating','reloading')
group=pathlib.Path('/sys/fs/cgroup/system.slice')/(grader+'.service')
assert not group.exists() or all(not p.read_text().strip() for p in group.rglob('cgroup.procs'))
proof={'verified_sha256':hashlib.sha256(verified.read_bytes()).hexdigest(),'checkpoint_sha256':head['checkpoint']['sha256'],'exit_sha256':hashlib.sha256(exits[0].read_bytes()).hexdigest(),'exit_files':len(exits),'grader_stopped':True}
original=pid()
if r['operation']=='kill':
 subprocess.run(['systemctl','kill','--kill-whom=main','--signal=SIGKILL',unit],check=True,capture_output=True)
 deadline=time.monotonic()+15
 while show(unit,'MainPID')!='0':
  assert time.monotonic()<deadline;time.sleep(.1)
 assert show(unit,'ActiveState')=='failed' and not pathlib.Path('/proc',str(original)).exists()
print(json.dumps({'proof':proof,'pid':original}))
""",
        data=json.dumps(request).encode(),
    )
    print(json.dumps(json.loads(result)))


if __name__ == "__main__":
    operate(sys.argv[1], sys.argv[2], json.loads(sys.stdin.read()))
