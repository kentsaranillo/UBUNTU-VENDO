"""Execute the firmware's actual restart branch with mocked hardware/network."""
from pathlib import Path
import subprocess,tempfile,unittest
ROOT=Path(__file__).parents[1]
class StationRestartTest(unittest.TestCase):
 def test_restart_requires_ack_and_never_interrupts_coins(self):
  source=(ROOT/'firmware/fleet/src/main.cpp').read_text()
  start=source.index('if (action == "restart") {')+len('if (action == "restart") {')
  depth=1;end=start
  while depth:
   depth+=(source[end]=='{')-(source[end]=='}');end+=1
  branch=source[start:end-1]
  harness=r'''#include <cassert>
#include <cstdint>
bool slotEnabled=false,pending=false,ackOk=false;
int ackCalls=0,restarts=0;
bool hasUnreportedCoins(){return pending;}
void setSlot(bool enabled){slotEnabled=enabled;}
bool acknowledge(uint32_t id){assert(id==42);++ackCalls;return ackOk;}
void delay(int){}
struct {void println(const char*){}} Serial;
struct {void restart(){++restarts;}} ESP;
void exercise(){uint32_t commandId=42;for(int i=0;i<1;++i){
'''+branch+r'''
}}
int main(){
 exercise();assert(ackCalls==1&&restarts==0);
 ackOk=true;exercise();assert(ackCalls==2&&restarts==1);
 slotEnabled=true;exercise();assert(ackCalls==2&&restarts==1);
 slotEnabled=false;pending=true;exercise();assert(ackCalls==2&&restarts==1);
}
'''
  with tempfile.TemporaryDirectory() as d:
   file=Path(d)/'restart.cpp';file.write_text(harness)
   binary=Path(d)/'restart'
   subprocess.run(['g++','-std=c++11',str(file),'-o',str(binary)],check=True,capture_output=True)
   subprocess.run([str(binary)],check=True,capture_output=True)
if __name__=='__main__':unittest.main()
