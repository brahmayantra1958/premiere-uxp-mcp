import {describe,expect,it,vi} from 'vitest';
import {uxpModules} from '../helpers/uxp-modules.js';

const png='C:/media/title.png',wav='C:/media/voice.wav';

/** Each getFootageInterpretation call returns a detached copy, as Premiere does;
 * only the transaction action writes the copy's rate back to the item. */
function fixture(options:{existing?:boolean;timebase?:string;ignoreRate?:boolean;paths?:string[]}={}){
  const items:any[]=[];
  const makeItem=(path:string,id:string)=>{const state={rate:30000/1001};return {name:path.split('/').pop(),getId:()=>id,getMediaFilePath:()=>path,state,
    getFootageInterpretation:async()=>{let value=state.rate;return {getFrameRate:()=>value,setFrameRate:(rate:number)=>{value=rate;return true;},get value(){return value;}};},
    createSetFootageInterpretationAction:(interpretation:any)=>()=>{if(!options.ignoreRate)state.rate=interpretation.value;}};};
  if(options.existing)items.push(makeItem(png,'old-png'));
  const root={getId:()=> 'root',getItems:()=>items};
  const transaction=vi.fn((f:any)=>{const actions:any[]=[];f({addAction:(a:any)=>actions.push(a)});actions.forEach(a=>a());return true;});
  const sequence={guid:'s',name:'S',...(options.timebase?{getTimebase:()=>options.timebase}:{})};
  let created=0;
  const project={guid:'p',path:'C:/work.prproj',getActiveSequence:()=>sequence,getRootItem:()=>root,lockedAccess:(f:any)=>f(),executeTransaction:transaction,
    importFiles:vi.fn((list:string[])=>{for(const path of list)items.push(makeItem(path,'new'+(created++)));return true;})};
  const load=uxpModules({Project:{getActiveProject:()=>project},FolderItem:{cast:(i:any)=>i===root?i:null},ClipProjectItem:{cast:(i:any)=>i}});
  const {PremiereHost}=load('apps/uxp-plugin/src/premiere-host.ts');
  return {project,transaction,items,run:(stillFrameRate?:unknown)=>new PremiereHost().dispatchCommand({command:'import_media',
    args:{expectedProjectId:'p',filePaths:options.paths??[png],...(stillFrameRate!==undefined?{stillFrameRate}:{})}})};
}

describe('import_media stillFrameRate (2026-11-06 agent-bridge #7)',()=>{
  it('reinterprets a newly imported still at the requested rate in one transaction and reads it back',async()=>{
    const f=fixture({paths:[png,wav]}),result=await f.run(30);
    expect(result).toMatchObject({status:'pass',after:{stillInterpretation:{requested:30,source:'argument',frameTicks:'8467200000',transaction:true,
      items:[{id:'new0',path:png,after:30,changed:true,status:'pass'}]}}});
    expect(result.after.stillInterpretation.items).toHaveLength(1);
    expect(f.transaction).toHaveBeenCalledTimes(1);expect(f.items.find(i=>i.getId()==='new1').state.rate).toBeCloseTo(29.97,2);
  });
  it('uses the target sequence timebase for "sequence"',async()=>{
    const f=fixture({timebase:'8467200000'}),result=await f.run('sequence');
    expect(result).toMatchObject({status:'pass',after:{stillInterpretation:{requested:30,source:'sequence',frameTicks:'8467200000',items:[{status:'pass'}]}}});
  });
  it('leaves an already imported still alone and says so as partial',async()=>{
    const f=fixture({existing:true}),result=await f.run(30);
    expect(result).toMatchObject({status:'partial',after:{stillInterpretation:{notReinterpreted:[{path:png,reason:'already_imported'}]}}});
    expect(result.errors[0]).toContain('already imported, not reinterpreted');
    expect(f.project.importFiles).not.toHaveBeenCalled();expect(f.transaction).not.toHaveBeenCalled();
  });
  it('refuses "sequence" without a timebase before importing anything',async()=>{
    const f=fixture(),result=await f.run('sequence');
    expect(result).toMatchObject({status:'fail',hostResult:{contentDispatched:false}});
    expect(result.errors[0]).toContain('sequence timebase did not read back');
    expect(f.project.importFiles).not.toHaveBeenCalled();
  });
  it('keeps the import but reports partial when the rate does not read back',async()=>{
    const f=fixture({ignoreRate:true}),result=await f.run(30);
    expect(result).toMatchObject({status:'partial',after:{imported:[png],stillInterpretation:{items:[{status:'fail',changed:true}]}}});
    expect(result.errors[0]).toContain('read back as 29.97');
  });
  it('changes nothing for imports without stillFrameRate',async()=>{
    const f=fixture(),result=await f.run();
    expect(result.status).toBe('pass');expect(result.after.stillInterpretation).toBeUndefined();expect(f.transaction).not.toHaveBeenCalled();
  });
});
