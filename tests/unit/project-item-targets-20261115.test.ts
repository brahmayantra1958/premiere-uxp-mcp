import {describe,it,expect,vi} from 'vitest';
import {uxpModules} from '../helpers/uxp-modules.js';

/** 510 root items, then a bin holding three late items and an empty
 * destination bin: every late target sits past the 500-item listing limit. */
function largeProject(){
  const hydrated:string[]=[];
  const item=(id:string)=>{const raw:any={name:id,label:0,getId:()=>id,
    getColorLabelIndex:()=>{hydrated.push(id);return raw.label;},
    createSetColorLabelAction:(index:number)=>()=>{raw.label=index;},
    createSetNameAction:(name:string)=>()=>{raw.name=name;}};return raw;};
  const lateItems=['late-1','late-2','late-3'].map(item);
  const lateBin={name:'Late bin',getId:()=> 'late-bin',getItems:()=>lateItems,
    createMoveItemAction:(raw:any,target:any)=>()=>{lateItems.splice(lateItems.indexOf(raw),1);target.children.push(raw);}};
  const destination:any={name:'Destination',getId:()=> 'dest',children:[],getItems:()=>destination.children};
  const rootItems=[...Array.from({length:510},(_,i)=>item('m'+i)),lateBin,destination];
  const root={getId:()=> 'root',getItems:vi.fn(()=>rootItems)};
  const transaction=vi.fn((f:any)=>{const actions:any[]=[];f({addAction:(a:any)=>actions.push(a)});actions.forEach(a=>a());return true;});
  const project={guid:'p',path:'C:/work.prproj',getActiveSequence:()=>({guid:'s',name:'S'}),getRootItem:()=>root,lockedAccess:(f:any)=>f(),executeTransaction:transaction};
  const load=uxpModules({Project:{getActiveProject:()=>project},FolderItem:{cast:(raw:any)=>raw.getItems?raw:null},ClipProjectItem:{cast:()=>null}});
  const {PremiereHost}=load('apps/uxp-plugin/src/premiere-host.ts');
  return {host:new PremiereHost(),root,transaction,hydrated};
}
const pin={expectedProjectId:'p',expectedSequenceId:'s'};

describe('project item edit targets past the 500-item listing limit',()=>{
  it('labels late items with one traversal before and one after, hydrating only the targets',async()=>{
    const {host,root,transaction,hydrated}=largeProject();
    const labels=[{projectItemId:'late-1',colorLabelIndex:3},{projectItemId:'late-3',colorLabelIndex:5},{projectItemId:'m2',colorLabelIndex:1}];
    const result=await host.dispatchCommand({command:'set_project_item_labels',args:{...pin,labels}});
    expect(result).toMatchObject({status:'pass',errors:[],after:[{id:'late-1',colorLabelIndex:3},{id:'late-3',colorLabelIndex:5},{id:'m2',colorLabelIndex:1}]});
    expect(transaction).toHaveBeenCalledOnce();
    expect(root.getItems).toHaveBeenCalledTimes(2);
    expect(new Set(hydrated)).toEqual(new Set(['late-1','late-3','m2']));
  });

  it('refuses missing targets before any transaction and names each missing ID',async()=>{
    const {host,transaction}=largeProject();
    const labels=[{projectItemId:'late-2',colorLabelIndex:2},{projectItemId:'gone-1',colorLabelIndex:1},{projectItemId:'gone-2',colorLabelIndex:1}];
    const error=await host.dispatchCommand({command:'set_project_item_labels',args:{...pin,labels}}).catch((e:any)=>e);
    expect(error).toMatchObject({code:'PROJECT_ITEM_NOT_FOUND'});
    expect(error.message).toContain('2 project item ID(s) not found');
    expect(error.message).toContain('gone-1, gone-2');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('renames and moves several late items with one lookup traversal per phase',async()=>{
    const {host,root}=largeProject();
    const renamed=await host.dispatchCommand({command:'rename_project_items',args:{...pin,renames:[{projectItemId:'late-1',name:'A'},{projectItemId:'late-2',name:'B'}]}});
    expect(renamed).toMatchObject({status:'pass',after:[{id:'late-1',name:'A'},{id:'late-2',name:'B'}]});
    expect(root.getItems).toHaveBeenCalledTimes(2);
    root.getItems.mockClear();
    const moved=await host.dispatchCommand({command:'move_project_items',args:{...pin,projectItemIds:['late-1','late-2'],targetBinId:'dest'}});
    expect(moved).toMatchObject({status:'pass',errors:[],after:[{id:'late-1',parentId:'dest'},{id:'late-2',parentId:'dest'}]});
    expect(root.getItems).toHaveBeenCalledTimes(3);
  });
});

describe('project listings past the former 500-item cap (2026-11-16)', () => {
  it('lists every project item and never reports truncation', async () => {
    const {host} = largeProject();
    const media = await host.dispatchCommand({command: 'inspect_media', args: {}});
    expect(media.items).toHaveLength(515);
    expect(media).toMatchObject({truncated: false, limit: Number.MAX_SAFE_INTEGER});
    expect(media.items.slice(-4).map((item: any) => item.id)).toEqual(['late-1', 'late-2', 'late-3', 'dest']);
  });
});
