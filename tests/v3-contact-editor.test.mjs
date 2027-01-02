import test from 'node:test'
import assert from 'node:assert/strict'
import { applyContactSave, contactNameParts, contactDisplayName } from '../public/v3/contact-editor.js'
const one = {name:'Amara Okafor',pun:'2000000001'}
const two = {name:'Chidi',pun:'2000000002'}
test('first and last name use the existing contact name field without truncation',()=>{
  assert.deepEqual(contactNameParts('Amara Jane Okafor'),['Amara','Jane Okafor'])
  assert.equal(contactDisplayName(' Amara ',' Okafor '),'Amara Okafor')
  assert.equal(contactDisplayName('Chidi',''),'Chidi')
  assert.throws(()=>applyContactSave([], {mode:'create',pun:one.pun,name:'x'.repeat(61)}),/60 characters/)
})
test('creating a contact and adding a number under an existing name preserve the original PUN',()=>{
  const created = applyContactSave([], {mode:'create',...one})
  const added = applyContactSave(created,{mode:'existing',pun:two.pun,name:one.name})
  assert.deepEqual(added,[one,{name:one.name,pun:two.pun}])
  assert.deepEqual(created,[one])
})
test('duplicate PUNs cannot be overwritten by create or add-existing actions',()=>{
  for (const mode of ['create','existing']) {
    assert.throws(()=>applyContactSave([one],{mode,pun:one.pun,name:'Different'}),/already saved/)
  }
})
test('edit changes only the selected display name and cannot replace another PUN',()=>{
  const edited=applyContactSave([one,two],{mode:'edit',pun:one.pun,originalPun:one.pun,name:'Ada'})
  assert.deepEqual(edited,[{name:'Ada',pun:one.pun},two])
  assert.throws(()=>applyContactSave([one,two],{mode:'edit',pun:two.pun,originalPun:one.pun,name:'Ada'}),/original number/)
})
test('reject unverified number and enforce the contact limit',()=>{
  assert.throws(()=>applyContactSave([],{mode:'create',name:'Name',pun:'08123'}),/verified/)
  const list=Array.from({length:200},(_,i)=>({pun:String(2000000000+i),name:'Contact '+i}))
  assert.throws(()=>applyContactSave(list,{mode:'create',pun:'3000000000',name:'Name'}),/Remove a contact/)
})
