import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'bailing-billing-ticket-'));
const entry = 'pub_CaseSensitive123';
const uid = '业务:person';
const secret = randomBytes(32).toString('hex');
const shortExpiry = (Math.floor(Date.now() / 1000) + 180) * 1000 + 984;
const session = { issuerId: 'issuer', sessionId: 'session', userId: 'operator', accountId: 'account', expiresAt: shortExpiry, unused: 'omit' };
const accountTicket = { id: 'model-ticket', issuer_id: 'issuer', account_id: '项目/001', actor_ref: uid, state: 'active', kind: 'ticket', expires_at: shortExpiry, credential: 'fixture-server-only' };
const env = { TICKET_ACCOUNT: JSON.stringify(accountTicket), ...process.env, TICKET_SESSION: JSON.stringify(session), PYTHONPATH: join(root, 'sdk/python'),
  PYTHONDONTWRITEBYTECODE: '1', DOTNET_NOLOGO: '1' };
const argv = [secret, uid, entry, String(shortExpiry)];
const missing = [];
function run(cmd, args, cwd = root) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env, timeout: 120_000 });
  if (r.error?.code === 'ENOENT') throw r.error;
  assert.equal(r.status, 0, r.stderr || r.stdout || String(r.error));
  return r.stdout.trim();
}
function check(name, invoke) {
  const start = Math.floor(Date.now() / 1000);
  let output;
  try { output = invoke(); }
  catch (e) { if (e.code !== 'ENOENT') throw e; missing.push(name); return; }
  const [direct, alias, long, expired, incomplete, account] = output.split(/\r?\n/).slice(-6);
  const end = Math.floor(Date.now() / 1000);
  function verify(ticket, viaAlias, capped) {
    const [ver, encoded, mac, ...extra] = ticket.split('.');
    assert.equal(ver, 'v2'); assert.deepEqual(extra, []); assert.match(encoded, /^[A-Za-z0-9_-]+$/);
    assert.equal(mac, createHmac('sha256', secret).update('v2.' + encoded).digest('hex'));
    const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString());
    const billing = { issuer_id: 'issuer', user_id: 'operator', session_id: 'session', ...(viaAlias ? { organization_id: '门店_A' } : { account_id: 'account' }) };
    assert.deepEqual(claims, { uid, exp: claims.exp, entry_key: entry, billing });
    if (capped) assert.ok(claims.exp >= start + 300 && claims.exp <= end + 300);
    else assert.equal(claims.exp, Math.floor(shortExpiry / 1000));
  }
  verify(direct, false, false); verify(alias, true, false); verify(long, false, true);
  assert.equal(expired, 'rejected'); assert.equal(incomplete, 'rejected');
  const [version, payload, signature] = account.split('.');
  assert.equal(version, 'v3');
  assert.equal(signature, createHmac('sha256', secret).update(version + '.' + payload).digest('hex'));
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), {uid, exp:Math.floor(shortExpiry / 1000), entry_key:entry,
    billing:{issuer_id:'issuer', account_id:accountTicket.account_id, ticket_id:accountTicket.id}});
  console.log('PASS', name);
}
try {
  const nodeSign = pathToFileURL(join(root, 'sdk/node/src/index.mjs')).href;
  check('Node', () => run(process.execPath, ['--input-type=module', '-e', `
    import { signBillingTicket as sign, signAccountTicket } from ${JSON.stringify(nodeSign)};
    const [key,uid,entry] = process.argv.slice(1); const s = JSON.parse(process.env.TICKET_SESSION);
    const issue = (session,org) => { try { console.log(sign(key,uid,entry,session,org)); } catch { console.log('rejected'); } };
    issue(s); issue(s,'门店_A'); issue({...s,expiresAt:s.expiresAt+86400000}); issue({...s,expiresAt:1}); issue({...s,userId:''});
    console.log(signAccountTicket(key,entry,JSON.parse(process.env.TICKET_ACCOUNT)));
  `, ...argv]));
  check('Python', () => run('python3', ['-c', `
from bailing_connect import sign_billing_ticket, sign_account_ticket
import json,os,sys
key,uid,entry=sys.argv[1:4]
s=json.loads(os.environ["TICKET_SESSION"])
for state,org in [(s,None),(s,"门店_A"),(dict(s,expiresAt=s["expiresAt"]+86400000),None),(dict(s,expiresAt=1),None),(dict(s,userId=""),None)]:
    try: print(sign_billing_ticket(key,uid,entry,state,org))
    except ValueError: print("rejected")
print(sign_account_ticket(key,entry,json.loads(os.environ["TICKET_ACCOUNT"])))
`, ...argv]));
  for (const pkg of ['php', 'php7']) {
    const phpSource = `
      require $argv[1]; $s = json_decode(getenv('TICKET_SESSION'), true);
      $issue = function($session,$org=null) use ($argv) {
        try { echo Bailing\\Connect\\Ticket::signBilling($argv[2],$argv[3],$argv[4],$session,$org), PHP_EOL; }
        catch (InvalidArgumentException $e) { echo "rejected", PHP_EOL; }
      };
      $issue($s); $issue($s,'门店_A'); $issue(array_merge($s,['expiresAt'=>$s['expiresAt']+86400000]));
      $issue(array_merge($s,['expiresAt'=>1])); $issue(array_merge($s,['userId'=>'']));
      echo Bailing\\Connect\\Ticket::signAccountTicket($argv[2],$argv[4],json_decode(getenv('TICKET_ACCOUNT'),true)), PHP_EOL;
    `;
    check(pkg, () => run(process.env[pkg === 'php7' ? 'BAILING_SDK_PHP7_BINARY' : 'BAILING_SDK_PHP_BINARY'] || 'php', ['-r', phpSource, join(root, 'sdk', pkg, 'src/Ticket.php'), ...argv]));
  }
  check('Java', () => {
    const source = join(temp, 'TicketDriver.java');
    writeFileSync(source, `
import java.util.*;
import com.bailing.connect.BailingConnect;
class TicketDriver {
    public static void main(String[] args) {
        long expiry = Long.parseLong(args[3]);
        for (int i=0; i<5; i++) {
            Map<String,Object> s=BailingConnect.mapOf("issuerId","issuer","userId",i==4?"":"operator","sessionId","session","accountId","account","expiresAt",i==3?1L:i==2?expiry+86400000:expiry);
            try { System.out.println(BailingConnect.signBillingTicket(args[0],args[1],args[2],s,i==1?"门店_A":null)); }
            catch(IllegalArgumentException e) { System.out.println("rejected"); }
        }
        Map<String,Object> t = BailingConnect.mapOf("id","model-ticket","issuer_id","issuer","account_id","项目/001","actor_ref",args[1],"kind","ticket","state","active","expires_at",expiry);
        System.out.println(BailingConnect.signAccountTicket(args[0],args[2],t));
    }
}`);
    run('javac', ['-encoding', 'UTF-8', '-d', temp, 'sdk/java/src/main/java/com/bailing/connect/BailingConnect.java', source]);
    return run('java', ['-cp', temp, 'TicketDriver', ...argv]);
  });
  check('Go', () => {
    const source = join(temp, 'ticket.go');
    writeFileSync(source, `package main
import ("encoding/json";"fmt";"os"; connect "github.com/bailinghub/bailinghub/sdk/go/bailingconnect")
func main() {
    var s connect.BillingTicketSession
    if err:=json.Unmarshal([]byte(os.Getenv("TICKET_SESSION")),&s); err!=nil { panic(err) }
    for i:=0; i<5; i++ {
        state:=s; org:=""; switch i {case 1: org="门店_A"; case 2: state.ExpiresAt+=86400000; case 3: state.ExpiresAt=1; case 4: state.UserID=""}
        ticket,err:=connect.SignBillingTicket(os.Args[1],os.Args[2],os.Args[3],state,org)
        if err!=nil {fmt.Println("rejected")} else {fmt.Println(ticket)}
    }
    var t connect.AccountModelTicket
    if err:=json.Unmarshal([]byte(os.Getenv("TICKET_ACCOUNT")),&t); err!=nil { panic(err) }
    ticket,err:=connect.SignAccountTicket(os.Args[1],os.Args[3],t)
    if err!=nil {panic(err)}; fmt.Println(ticket)
}`);
    return run('go', ['run', source, ...argv], join(root, 'sdk/go'));
  });
  check('.NET', () => {
    // dotnet writes obj/bin beside referenced projects. Keep all generated files in the fixture directory.
    const sandbox = join(temp, 'dotnet'); mkdirSync(sandbox);
    const sdk = join(sandbox, 'Bailing.Connect'); cpSync(join(root, 'sdk/dotnet/Bailing.Connect'), sdk, { recursive: true });
    const driver = join(sandbox, 'Driver'); mkdirSync(driver);
    writeFileSync(join(driver, 'Driver.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup><ItemGroup><ProjectReference Include="../Bailing.Connect/Bailing.Connect.csproj" /></ItemGroup></Project>');
    writeFileSync(join(driver, 'Program.cs'), `
using System.Text.Json;
using Bailing.Connect;
var expiry = long.Parse(args[3]);
for (var i=0; i<5; i++) {
    var session=JsonSerializer.SerializeToElement(new { issuerId="issuer",userId=i==4?"":"operator",sessionId="session",accountId="account",expiresAt=i==3?1L:i==2?expiry+86400000:expiry });
    try { Console.WriteLine(BailingConnect.SignBillingTicket(args[0],args[1],args[2],session,i==1?"门店_A":null)); }
    catch(ArgumentException) { Console.WriteLine("rejected"); }
}
Console.WriteLine(BailingConnect.SignAccountTicket(args[0],args[2],JsonDocument.Parse(Environment.GetEnvironmentVariable("TICKET_ACCOUNT")!).RootElement));`);
    return run('dotnet', ['run', '--project', driver, '--', ...argv]);
  });
  if (missing.length) {
    console.log('SKIP missing toolchains:', missing.join(', '));
    if (process.argv.includes('--require-all')) process.exitCode = 1;
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
