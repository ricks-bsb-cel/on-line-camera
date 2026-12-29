#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libuvc/libuvc.h"
#include "libuvc/libuvc_internal.h"
void _uvc_process_payload(uvc_stream_handle_t*,uint8_t*,size_t);
void _uvc_process_bulk_transfer(uvc_stream_handle_t*,uint8_t*,size_t,size_t);
#define F 600
static uint8_t *orig[F]; static size_t olen[F];
/* payload = bytes por pacote UVC com cabecalho; announced = o que a camera declara */
static int run(size_t payload,size_t announced,int eof,int pts,int patched){
  static struct uvc_device_handle dh; uvc_stream_handle_t *s=calloc(1,sizeof *s); s->devh=&dh;
  s->cur_ctrl.dwMaxVideoFrameSize=4<<20; s->outbuf=malloc(4<<20); s->holdbuf=malloc(4<<20);
  s->meta_outbuf=malloc(65536); s->meta_holdbuf=malloc(65536);
  pthread_mutex_init(&s->cb_mutex,0); pthread_cond_init(&s->cb_cond,0);
  s->running=1; s->bulk_max_payload=announced; s->seq=1;
  uint8_t *pl=malloc(payload+16), t[16384]; int ok=0; uint32_t seen=s->hold_seq; int hl=pts?12:2;
  for(int f=0;f<F;f++){ size_t off=0; while(off<olen[f]){ size_t n=olen[f]-off; if(n>payload-hl) n=payload-hl; int last=off+n==olen[f];
      memset(pl,0,16); pl[0]=hl; pl[1]=0x80|(f&1)|(eof&&last?2:0)|(pts?0x0c:0); if(pts){uint32_t p=f*3003; memcpy(pl+2,&p,4); uint16_t sof=off>>10; memcpy(pl+10,&sof,2);} memcpy(pl+hl,orig[f]+off,n); off+=n;
      size_t tot=n+hl; for(size_t q=0;;q+=16384){ size_t m=tot-q>16384?16384:tot-q; memcpy(t,pl+q,m);
        if(patched)_uvc_process_bulk_transfer(s,t,m,16384); else _uvc_process_payload(s,t,m);
        if(s->hold_seq!=seen){ seen=s->hold_seq; for(int k=f>0?f-1:0;k<=f;k++) if(s->hold_bytes==olen[k]&&!memcmp(s->holdbuf,orig[k],olen[k])) {ok++;break;} }
        if(m<16384) break; if(q+m==tot){ if(tot<payload||1){} if(tot==payload) break; } }
  } } return ok; }
int main(){ srand(7); for(int f=0;f<F;f++){ olen[f]=150000+rand()%500000; if(f%7==0) olen[f]=16384*(10+f%20)-12; orig[f]=malloc(olen[f]); for(size_t i=0;i<olen[f];i++) orig[f][i]=rand()>>7; orig[f][0]=0xff; orig[f][1]=0xd8; }
  struct {const char*n; size_t p,a;int e,pt;} c[]={{"quadro inteiro num pacote",4<<20,4<<20,1,1},{"pacotes de 512 KB",524288,524288,1,1},{"64 KB",65536,65536,1,1},{"64 KB sem PTS",65536,65536,1,0},{"16 KB",16384,16384,1,1},{"3 KB",3072,3072,1,1},{"declara 16 KB, envia 512 KB",524288,16384,1,1},{"declara 3 MB, envia 16 KB",16384,3<<20,1,1},{"64 KB sem marcar fim",65536,65536,0,1}};
  for(int i=0;i<9;i++) printf("%-30s antes %3d/%d  depois %3d/%d\n",c[i].n,run(c[i].p,c[i].a,c[i].e,c[i].pt,0),F,run(c[i].p,c[i].a,c[i].e,c[i].pt,1),F); }
