import {it,expect,vi} from 'vitest';
import {exactTicksFromSeconds} from '../../apps/uxp-plugin/src/tick-conversion.js';
import {uxpModules} from '../helpers/uxp-modules.js';

type FixtureOptions={audioOnly?:boolean;noCreate?:boolean;invalidate?:boolean;frameRate?:number;startSeconds?:number;endSeconds?:number;
  /** Sequence frame ticks returned by getTimebase. */timebase?:string;mediaPath?:string;
  /** How the created subclip answers getInPoint/getOutPoint. */bounds?:'sentinel'|'throw';
  /** Project columns returned for the created subclip; absent means the call throws. */columns?:Array<{ColumnID:string;ColumnValue:string}>};
function fixture(count:number,options:FixtureOptions={}){
  let generation=0;
  const time=(seconds:number)=>({seconds,ticks:String(Math.round(seconds*254016000000))});
  const items:any[]=Array.from({length:count},(_,i)=>({name:'media'+i,getId:()=> 'm'+i}));
  const transaction=vi.fn((f:any)=>{const actions:any[]=[];f({addAction:(a:any)=>actions.push(a)});actions.forEach(a=>a());return true;});
  const sentinel={seconds:-1,ticks:'-254016000000'};
  const create=vi.fn((_name:string,start:any,end:any,_hard:boolean,flags:any)=>()=>{
    expect(flags).toEqual({takeVideo:!options.audioOnly,takeAudio:true});
    if(options.noCreate)return;
    items.push({name:'Part',getId:()=> 'created',
      getInPoint:(type:number)=>{if(options.bounds==='throw')throw Error('Illegal Parameter type');expect(type).toBe(options.audioOnly?2:1);return options.bounds==='sentinel'?sentinel:start;},
      getOutPoint:()=>options.bounds==='sentinel'?sentinel:end});
  });
  const source={name:'Source',getId:()=> 'source'};items.unshift(source);
  const root={getId:()=> 'root',getItems:()=>{generation++;return items;}};
  const sequence={guid:'s',name:'S',...(options.timebase?{getTimebase:()=>options.timebase}:{})};
  const project={guid:'p',path:'C:/scratch.prproj',getActiveSequence:()=>sequence,getRootItem:()=>root,lockedAccess:(f:any)=>f(),executeTransaction:transaction};
  const columns=vi.fn(async(item:any)=>{if(!options.columns)throw Error('columns unavailable');expect(item.getId()).toBe('created');return JSON.stringify(options.columns);});
  const load=uxpModules({Project:{getActiveProject:()=>project},FolderItem:{cast:(i:any)=>i===root?i:null},Constants:{MediaType:{VIDEO:1,AUDIO:2}},
    Metadata:{getProjectColumnsMetadata:columns},
    ClipProjectItem:{cast:(i:any)=>{if(i!==source)return i;const born=generation;return {...source,createSubClipAction:(...args:any[])=>{
      if(options.invalidate&&born!==generation)throw Error('The script object is no longer valid');return create(...args as Parameters<typeof create>);
    },...(options.frameRate!==undefined?{getFootageInterpretation:async()=>({getFrameRate:()=>options.frameRate})}:{}),
    ...(options.mediaPath?{getMediaFilePath:async()=>options.mediaPath}:{})};}},
    TickTime:{createWithTicks:(t:string)=>({ticks:t,seconds:Number(t)/254016000000}),createWithSeconds:time}});
  const {PremiereHost}=load('apps/uxp-plugin/src/premiere-host.ts');
  return {transaction,create,columns,run:()=>new PremiereHost().dispatchCommand({command:'create_subclip',args:{expectedProjectId:'p',expectedSequenceId:'s',projectItemId:'source',name:'Part',
    startSeconds:options.startSeconds??59.0172916667,endSeconds:options.endSeconds??70.5287916667,hardBoundaries:false,takeVideo:!options.audioOnly,takeAudio:true}})};
}
it.each([false,true])('finds a newly created subclip beyond 500 entries and reads the requested medium (audio only: %s)',async audioOnly=>{
  const f=fixture(510,{audioOnly});expect(await f.run()).toMatchObject({status:'pass',after:{created:{id:'created'},rangeReadback:'available'}});
  expect(f.transaction).toHaveBeenCalledTimes(1);
});
it('reacquires the source after project traversal before constructing the subclip action',async()=>{
  const f=fixture(30,{invalidate:true});expect(await f.run()).toMatchObject({status:'pass'});
  expect(f.transaction).toHaveBeenCalledTimes(1);
});
it('retains failure when Premiere accepts the transaction but creates nothing (F 97b74a36)',async()=>{
  const f=fixture(30,{noCreate:true}),result=await f.run();
  expect(result).toMatchObject({status:'fail',before:{count:31},after:{count:31}});
  expect(result.after.created).toBeUndefined();expect(f.transaction).toHaveBeenCalledTimes(1);expect(f.create).toHaveBeenCalledTimes(1);
});
it('snaps a float-noise end such as 5.333333 s to frame 160 on a 30 fps source and reports the frames it used',async()=>{
  const f=fixture(3,{frameRate:30,startSeconds:0,endSeconds:5.333333}),result=await f.run();
  expect(result).toMatchObject({status:'pass',after:{requestedRange:{outPoint:{ticks:String(160n*8467200000n)}},
    frameGrid:{status:'source_frame_grid',frameTicks:'8467200000',startFrame:'0',endFrame:'160',startSnapped:false,endSnapped:true}}});
  expect(f.create.mock.calls[0]![2].ticks).toBe(String(160n*8467200000n));
});
it('refuses a between-frames end before any transaction and names the two nearest source frames',async()=>{
  const f=fixture(3,{frameRate:30,startSeconds:0,endSeconds:5.35});
  await expect(f.run()).rejects.toMatchObject({code:'SUBCLIP_TIME_OFF_FRAME_GRID',message:expect.stringContaining('5.333333 (frame 160) or 5.366667 (frame 161)'),
    details:{contentDispatched:false,retryable:false,errorClassification:'preflight'}});
  expect(f.transaction).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled();
});
it('keeps NTSC boundaries exact and leaves audio-only subclips sample-exact',async()=>{
  const ntsc=fixture(3,{frameRate:24000/1001,startSeconds:1.001,endSeconds:5.005});
  expect(await ntsc.run()).toMatchObject({status:'pass',after:{frameGrid:{frameTicks:'10594584000',startFrame:'24',endFrame:'120',startSnapped:false,endSnapped:false}}});
  const audio=fixture(3,{audioOnly:true,frameRate:30,startSeconds:0,endSeconds:5.35});
  expect(await audio.run()).toMatchObject({status:'pass',after:{frameGrid:{status:'unavailable'}}});
});
it('snaps an audio-only end within decimal noise to the sequence grid and keeps real between-frame audio sample-exact (agent-bridge #6)',async()=>{
  const noisy=fixture(3,{audioOnly:true,timebase:'8467200000',startSeconds:0,endSeconds:111.133333});
  expect(await noisy.run()).toMatchObject({status:'pass',after:{requestedRange:{outPoint:{ticks:String(3334n*8467200000n)}},
    frameGrid:{status:'sequence_frame_grid',frameTicks:'8467200000',startOnGrid:true,endOnGrid:true,startSnapped:false,endSnapped:true}}});
  const exact=fixture(3,{audioOnly:true,timebase:'8467200000',startSeconds:0,endSeconds:5.35});
  expect(await exact.run()).toMatchObject({status:'pass',after:{requestedRange:{outPoint:{ticks:exactTicksFromSeconds(5.35)}},
    frameGrid:{status:'sequence_frame_grid',endOnGrid:false,endSnapped:false}}});
});
it('names stillFrameRate when a still image refuses an off-grid time, and only for stills (agent-bridge #7)',async()=>{
  const still=fixture(3,{frameRate:30000/1001,mediaPath:'C:/media/Title Card.PNG',startSeconds:0,endSeconds:1});
  await expect(still.run()).rejects.toMatchObject({code:'SUBCLIP_TIME_OFF_FRAME_GRID',message:expect.stringMatching(/still image interpreted at 29\.970 fps; import it with stillFrameRate/)});
  const movie=fixture(3,{frameRate:30000/1001,mediaPath:'C:/media/clip.mov',startSeconds:0,endSeconds:1});
  await expect(movie.run()).rejects.toMatchObject({code:'SUBCLIP_TIME_OFF_FRAME_GRID',message:expect.not.stringContaining('stillFrameRate')});
  expect(still.transaction).not.toHaveBeenCalled();expect(movie.transaction).not.toHaveBeenCalled();
});
it('reads sentinel subclip bounds from the project columns of the same traversal entry (agent-bridge #5)',async()=>{
  const end=String(160n*8467200000n);
  const f=fixture(3,{frameRate:30,startSeconds:0,endSeconds:5.333333,bounds:'sentinel',columns:[{ColumnID:'Column.Intrinsic.SubclipStart',ColumnValue:'0'},{ColumnID:'Column.Intrinsic.SubclipEnd',ColumnValue:end}]});
  expect(await f.run()).toMatchObject({status:'pass',after:{created:{id:'created'},rangeReadback:'project_columns',range:{inPoint:{ticks:'0'},outPoint:{ticks:end}}}});
  expect(f.columns).toHaveBeenCalledTimes(1);
});
it('fails when the project columns show different subclip bounds',async()=>{
  const f=fixture(3,{frameRate:30,startSeconds:0,endSeconds:5.333333,bounds:'sentinel',columns:[{ColumnID:'Column.Intrinsic.SubclipStart',ColumnValue:'0'},{ColumnID:'Column.Intrinsic.SubclipEnd',ColumnValue:String(159n*8467200000n)}]});
  expect(await f.run()).toMatchObject({status:'fail',after:{created:{id:'created'},rangeReadback:'project_columns'}});
});
it('returns partial with the created ID when no bounds read back, instead of an unknown error (agent-bridge #5, f5bc1d51)',async()=>{
  const f=fixture(3,{frameRate:30,startSeconds:0,endSeconds:5.333333,bounds:'throw'}),result=await f.run();
  expect(result).toMatchObject({status:'partial',after:{created:{id:'created'},rangeReadback:'unavailable'}});
  expect(result.errors[0]).toContain('created the subclip but its bounds did not read back');
  expect(f.transaction).toHaveBeenCalledTimes(1);
});
