import {describe,expect,it} from 'vitest';
import {uxpModules} from '../helpers/uxp-modules.js';

const frame=8467200000n,ticksPerSecond=254016000000;
const tick=(ticks:bigint)=>({ticks:String(ticks),seconds:Number(ticks)/ticksPerSecond});

/** One 30 fps video track with named neighbours (in frames). The overwrite
 * action records the tick time it was given and places a clip of the next
 * queued length there, so the test sees what Premiere would be asked to do. */
function fixture(neighbours:Array<[name:string,start:number,end:number]>,placedFrames:number[]){
  const clip=(name:string,projectItem:any,start:bigint,end:bigint)=>({getProjectItem:()=>projectItem,getName:()=>name,getStartTime:()=>tick(start),getEndTime:()=>tick(end)});
  const items:any[]=neighbours.map(([name,start,end])=>clip(name,{name,getId:()=>name},BigInt(start)*frame,BigInt(end)*frame));
  const source={name:'source',getId:()=> 'source'},dispatched:string[]=[];
  const sequence={guid:'s',name:'Sequence',getTimebase:()=>String(frame),getVideoTrackCount:()=>1,getAudioTrackCount:()=>1,
    getVideoTrack:()=>({getTrackItems:()=>items}),getAudioTrack:()=>({getTrackItems:()=>[]})};
  const root={getId:()=> 'root',getItems:()=>[source]};
  const project={guid:'p',path:'C:/test.prproj',getActiveSequence:()=>sequence,getRootItem:()=>root,lockedAccess:(f:any)=>f(),
    executeTransaction:(f:any)=>{const actions:any[]=[];f({addAction:(a:any)=>actions.push(a)});actions.forEach(a=>a());return true;}};
  const editor={createOverwriteItemAction:(_item:any,time:any)=>()=>{dispatched.push(time.ticks);const start=BigInt(time.ticks);items.push(clip('source',source,start,start+BigInt(placedFrames.shift()!)*frame));}};
  const load=uxpModules({Project:{getActiveProject:()=>project},Constants:{TrackItemType:{CLIP:1}},FolderItem:{cast:(r:any)=>r===root?r:null},ClipProjectItem:{cast:(r:any)=>r},
    SequenceEditor:{getEditor:()=>editor},TickTime:{createWithSeconds:(seconds:number)=>({seconds,ticks:String(Math.round(seconds*ticksPerSecond))}),createWithTicks:(ticks:string)=>({ticks,seconds:Number(ticks)/ticksPerSecond})}});
  const {PremiereHost}=load('apps/uxp-plugin/src/premiere-host.ts');
  const place=(placements:Array<{timeSeconds:number;expectedDurationSeconds:number}>)=>new PremiereHost().dispatchCommand({command:'place_clips',args:{expectedProjectId:'p',expectedSequenceId:'s',
    placements:placements.map(p=>({projectItemId:'source',videoTrackIndex:0,mode:'overwrite',expectedMediaTypes:['video'],requireEmpty:true,...p}))}});
  return {place,dispatched};
}

describe('requireEmpty checks the frame Premiere will place on (2026-11-06 agent-bridge #4)',()=>{
  it('places a 6-decimal start right after a neighbour instead of reading the neighbour as occupying (pmcp-log 142)',async()=>{
    const f=fixture([['left',1361,1396]],[126]);
    expect(await f.place([{timeSeconds:46.533333,expectedDurationSeconds:4.200033333}])).toMatchObject({status:'pass',
      after:{placementTiming:[{startTicks:String(1396n*frame),startRounding:'nearest_sequence_frame'}]}});
    expect(f.dispatched).toEqual([String(1396n*frame)]);
  });
  it('fits a padded start between two neighbours (pmcp-log 1615: 111.133366667 s for 8 s before the next clip at frame 3574)',async()=>{
    const f=fixture([['left',3161,3334],['right',3574,3803]],[240]);
    expect(await f.place([{timeSeconds:111.133366667,expectedDurationSeconds:8}])).toMatchObject({status:'pass'});
    expect(f.dispatched).toEqual([String(3334n*frame)]);
  });
  it('accepts two adjacent padded placements in one call (pmcp-log 1761/1777)',async()=>{
    const f=fixture([['before',3900,3925],['after',4035,4100]],[40,70]);
    expect(await f.place([{timeSeconds:130.833366667,expectedDurationSeconds:1.333366667},{timeSeconds:132.1667,expectedDurationSeconds:2.333366667}])).toMatchObject({status:'pass'});
    expect(f.dispatched).toEqual([String(3925n*frame),String(3965n*frame)]);
  });
  it('names a real occupant with its track and frames (pmcp-log 1369)',async()=>{
    const f=fixture([['occupant',0,360]],[150]),result=await f.place([{timeSeconds:0,expectedDurationSeconds:5}]);
    expect(result).toMatchObject({status:'fail',hostResult:{contentDispatched:false}});
    expect(result.errors[0]).toContain('Requested destination range frames 0-150 (0.000000-5.000000 s) contains 1 clip(s): occupant [video track 0, frames 0-360 (0.000000-12.000000 s)]');
    expect(f.dispatched).toEqual([]);
  });
  it('still refuses two requests that overlap on the placed frames',async()=>{
    const f=fixture([],[60,30]),result=await f.place([{timeSeconds:10,expectedDurationSeconds:2},{timeSeconds:11.999999,expectedDurationSeconds:1}]);
    expect(result).toMatchObject({status:'pass'});
    const g=fixture([],[60,30]),overlap=await g.place([{timeSeconds:10,expectedDurationSeconds:2},{timeSeconds:11.95,expectedDurationSeconds:1}]);
    expect(overlap).toMatchObject({status:'fail',hostResult:{contentDispatched:false}});expect(overlap.errors[0]).toContain('PLACEMENT_REQUESTS_OVERLAP');
    expect(g.dispatched).toEqual([]);
  });
});
