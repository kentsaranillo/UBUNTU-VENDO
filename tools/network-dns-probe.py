#!/usr/bin/env python3
"""Fixed DNS probe bound to a Linux WAN device, not just a source address."""
import ipaddress,json,re,secrets,socket,struct,sys,time

def probe(server,transport,interface):
    if server not in ('8.8.8.8','1.1.1.1') or transport not in ('udp','tcp') or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,15}',interface):raise ValueError('Invalid fixed DNS probe')
    started=time.monotonic();identifier=secrets.randbelow(65536);query=struct.pack('!HHHHHH',identifier,0x0100,1,0,0,0)+b'\x07example\x03com\x00\x00\x01\x00\x01'
    result={'server':server,'transport':transport,'interface':interface,'ok':False}
    try:
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM if transport=='udp' else socket.SOCK_STREAM) as connection:
            connection.settimeout(1.8)
            connection.setsockopt(socket.SOL_SOCKET,socket.SO_BINDTODEVICE,interface.encode()+b'\0')
            connection.connect((server,53))
            if transport=='udp':connection.send(query);response=connection.recv(4096)
            else:
                connection.sendall(struct.pack('!H',len(query))+query)
                response=b''
                while len(response)<2:response+=connection.recv(2-len(response)) or (_ for _ in ()).throw(OSError('Closed DNS connection'))
                size=struct.unpack('!H',response)[0];response=b''
                while len(response)<size:response+=connection.recv(size-len(response)) or (_ for _ in ()).throw(OSError('Closed DNS connection'))
            if len(response)<12 or struct.unpack('!H',response[:2])[0]!=identifier:raise ValueError('Invalid DNS response')
            flags=struct.unpack('!H',response[2:4])[0];rcode=flags&15
            result.update(ok=bool(flags&0x8000) and rcode==0 and struct.unpack('!H',response[6:8])[0]>0,rcode=rcode,error=None if rcode==0 else 'DNS response code '+str(rcode))
    except (OSError,ValueError) as error:result['error']='DNS request timed out' if isinstance(error,TimeoutError) else 'Resolver unreachable on this WAN'
    result['latency_ms']=round((time.monotonic()-started)*1000);return result

if __name__=='__main__':
    try:print(json.dumps(probe(*sys.argv[1:])))
    except (ValueError,TypeError):raise SystemExit('Invalid DNS probe')
