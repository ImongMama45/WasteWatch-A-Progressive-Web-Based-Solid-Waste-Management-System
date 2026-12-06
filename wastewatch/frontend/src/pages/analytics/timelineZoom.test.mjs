import test from 'node:test'
import assert from 'node:assert/strict'
import { edgeProgress, edgeSpeed, edgeWindow, wheelSize, timelinePointers, windowStops, zoomWindow } from './timelineZoom.js'

test('dated ticks stay in range, including year changes and off-center pinches', () => {
  const stops = [{ origin: Date.UTC(2026,11,5) }]
  for (const size of [6,9.25,30,117,731]) for (const d of [0,20,27,731]) for (const f of [0,.5,1]) {
    const view = zoomWindow(size,d,731,f)
    assert.ok(view.start >= 0 && view.end <= 731 && view.start <= d && d <= view.end)
    const ticks = windowStops(stops,view)
    assert.equal(ticks.length,7)
    assert.equal(ticks[6].days, view.end)
  }
  assert.equal(windowStops(stops,zoomWindow(6,20,731))[3].short,'Dec 25')
})

test('two fingers zoom both ways without a stray pick, then single-finger drag resumes', () => {
  const picks = [], zooms = []
  const state = { points: new Map() }
  const h = timelinePointers(state, {size:30, edge:()=>{}, locate:x=>({day:x,fraction:.5}),
    zoom:(level,d)=>zooms.push([level,d]), pick:d=>picks.push(d), pause:()=>{} })
  const target = { setPointerCapture(){}, closest(){} }
  const e = (pointerId,clientX) => ({pointerId,clientX,clientY:0,button:0,target,currentTarget:target})
  h.onPointerDown(e(1,10))
  h.onPointerDown(e(2,30))
  for (const x of [41,60,40,29]) h.onPointerMove(e(2,x))
  assert.deepEqual(zooms,[[600/31,20],[12,20],[20,20],[600/19,20]])
  h.onPointerUp(e(2,29))
  h.onPointerMove(e(1,0))
  h.onPointerCancel(e(1,0))
  assert.deepEqual(picks,[])
  h.onPointerDown(e(3,10))
  h.onPointerMove(e(3,20))
  h.onPointerUp(e(3,23))
  assert.deepEqual(picks,[20,23])
})

test('holding either edge rolls through weeks and months and stops at forecast limits', () => {
  for (const span of [6, 30, 17.3]) {
    let v = zoomWindow(span,0,731)
    for (let i=0;i<800;i++) v = edgeWindow(v,1,731)
    assert.equal(v.end,731)
    for (let i=0;i<800;i++) v = edgeWindow(v,-1,731)
    assert.equal(v.start,0)
    assert.equal(v.size,span)
  }
  assert.ok(wheelSize(30,{deltaY:-20,deltaMode:0}) < 30)
  assert.ok(wheelSize(30,{deltaY:1,deltaMode:1}) > 30)
})

test('edge scrolling starts only during a drag and stops on return, pinch or cancel', () => {
  const state = {points:new Map()}
  const edges = []
  const h = timelinePointers(state, {size:30, locate:x=>({day:x,fraction:x/100,speed:edgeSpeed(x,100,8)}),
    edge:d=>edges.push(d), pause(){}, pick(){}, zoom(){} })
  const target = {setPointerCapture(){}, closest(){}}
  const e = (clientX,pointerId=1) => ({pointerId,clientX,clientY:0,button:0,target,currentTarget:target})
  h.onPointerDown(e(10))
  h.onPointerMove(e(0))
  h.onPointerMove(e(50))
  h.onPointerMove(e(100))
  h.onPointerDown(e(70,2))
  h.onPointerCancel(e(70,2))
  h.onPointerUp(e(100))
  assert.deepEqual(edges,[0,-8,0,8,0,0,0])
})

test('phone edge speed ramps symmetrically, slows on return and caps outside the plot', () => {
  const speed = x => edgeSpeed(x, 350, 25)
  assert.deepEqual([324,325,337.5,350,380,337.5,325,324].map(speed), [0,1,2.75,8,8,2.75,1,0])
  for (const x of [0,10,25]) assert.equal(speed(x), -speed(350-x))
  for (const fps of [30,60,120]) {
    let progress = 0
    for (let i=0;i<fps;i++) progress = edgeProgress(progress, i < fps/2 ? 1 : 8, 1000/fps)
    assert.ok(Math.abs(progress - 4.5) < 1e-9)
  }
  assert.ok(edgeProgress(0,8,60000) < 1)
})
