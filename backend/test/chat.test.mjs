import {test} from 'node:test';
import assert from 'node:assert/strict';
import {answer,validate,completeComparison} from '../dist/answer.js';
import {ObjectId} from 'mongodb';

const ref={id:'E1',documentId:String(new ObjectId()),chunkId:String(new ObjectId()),revision:1,
  filename:'sample.pdf',pageNo:2,heading:'Billing',passage:'Paper 17.00\nInk 9.00',
  anchors:[{quote:'Paper 17.00',box:[1,1,40,8]},{quote:'Ink 9.00',box:[2,10,28,18]}]};
const claim={text:'Paper costs 17.00.',id:'E1',quote:'Paper 17.00'};
test('bind a verbatim quote to its region and reject invented evidence or figures',()=>{
  const check=changes=>validate({claims:[{...claim,...changes}]},[ref]);
  assert.deepEqual(check({})[0].citation.anchor.box,[1,1,40,8]);
  assert.deepEqual(check({quote:ref.passage})[0].citation.anchor.box,[1,1,40,18]);
  assert.throws(()=>check({id:'E2'}));
  assert.throws(()=>check({quote:'Paper 19.00'}));
  assert.throws(()=>check({text:'Paper costs 7.00.'}));
});
test('a missing general rule is restored as an anchored excerpt only for comparisons',()=>{
  const passage='Standard claims must arrive within 45 business days.';
  const rule={...ref,id:'E2',passage,anchors:[{quote:passage,box:[1,2,40,8]}]};
  const claims=validate({claims:[claim]},[ref]);
  assert.equal(completeComparison(claims,[rule],'What is the deadline?').length,1);
  const result=completeComparison(claims,[rule],'Compare the deadlines.');
  assert.equal(result.length,2);
  assert.equal(result[1].citation.anchor.quote,passage);
  assert.equal(completeComparison(result,[rule],'Compare the deadlines.').length,2);
});
test('provider errors and unverifiable claims use labelled extracts',async t=>{
  process.env.GEMINI_API_KEY='mock-only';
  process.env.CHAT_CALLS_PER_MINUTE='6';
  const call=()=>answer('Paper','',[ref],'gemini-test',true,new AbortController().signal);
  const mock=t.mock.method(globalThis,'fetch',async()=>new Response('',{status:429}));
  assert.equal((await call()).mode,'quota');
  mock.mock.mockImplementation(async()=>{throw Error('failure')});
  assert.equal((await call()).mode,'unavailable');
  mock.mock.mockImplementation(async()=>Response.json({candidates:[{finishReason:'STOP',
    content:{parts:[{text:JSON.stringify({claims:[{...claim,id:'E7'}]})}]}}]}));
  const result=await call();
  assert.equal(result.mode,'invalid');
  assert.equal(result.citations[0].anchor.quote,ref.passage);
  assert.equal((await answer('Missing','',[],'gemini-test',true,new AbortController().signal)).mode,'unsupported');
  assert.equal(mock.mock.callCount(),3);
});
