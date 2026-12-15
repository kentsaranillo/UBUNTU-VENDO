"""Run ordered fictional preview stages and retain bounded, credential-free evidence."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

parser=argparse.ArgumentParser()
parser.add_argument('--env-file',required=True)
parser.add_argument('--map-file')
parser.add_argument('--state-file',required=True)
parser.add_argument('--evidence-file',required=True)
parser.add_argument('--stages',required=True)
args=parser.parse_args()
evidence=Path(args.evidence_file).resolve()
checkout=Path(__file__).resolve().parents[3]
if evidence.is_relative_to(checkout):raise SystemExit('Evidence must stay outside checkout')
for stage in args.stages.split(','):
    command=[sys.executable,str(Path(__file__).with_name('run_preview.py')),
        '--env-file',args.env_file,'--state-file',args.state_file,'--stage',stage]
    if args.map_file:command+=['--map-file',args.map_file]
    result=subprocess.run(command,text=True,capture_output=True)
    evidence.parent.mkdir(parents=True,exist_ok=True)
    with evidence.open('a',encoding='utf-8') as file:file.write(result.stdout)
    if result.returncode:
        print(result.stdout,end='');raise SystemExit(result.returncode)
    value=json.loads(result.stdout.strip().splitlines()[-1])
    if 'subscriptions' in value:
        for row in value['subscriptions'].values():
            if row['observed_fresh'] and row['observed_state']=='applied':
                expected='full' if row['desired_enabled'] else 'blocked'
                if row['observed_mode']!=expected:
                    raise SystemExit('Current applied state contradicts desired mode at stage '+stage)
        states={kind:{field:row[field] for field in ('desired_enabled','desired_sequence','observed_state','observed_mode','observed_fresh')} for kind,row in value['subscriptions'].items()}
    else:
        if stage=='native-ack':
            for row in value.get('services',[]):
                if row['activation']['state']!='applied':raise SystemExit('Native ACK did not apply current command')
                if row['desired']['enabled'] and (not row['observed']['fresh'] or row['observed']['mode']!='full'):raise SystemExit('Native grant lacks current runtime witness')
                if row.get('expiry_mode_at_deadline') not in ('blocked',None):raise SystemExit('Native finite expiry failed closed check')
        states={row['external_service_key']:{'desired_enabled':row['desired']['enabled'],'activation':row['activation']['state'],'observed_mode':row['observed']['mode'],'expiry_mode_at_deadline':row.get('expiry_mode_at_deadline')} for row in value.get('services',[])}
    print(json.dumps({'stage':stage,'states':states,'physical_hardware_verified':False}),flush=True)
