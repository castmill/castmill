/* oxlint-disable no-unused-expressions */
/// <reference types="node" />

import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  SinonSpy,
  spy,
  createStubInstance,
  restore,
  useFakeTimers,
  stub,
  SinonFakeTimers,
} from 'sinon';

// Add these interfaces for the child
interface TimelineBasicSpy extends TimelineBasic {
  play: SinonSpy;
  seek: SinonSpy;
  pause: SinonSpy;
}

interface TimelineItemSpy {
  start: number;
  duration: number;
  repeat?: boolean;
  child: TimelineBasicSpy;
}

import {
  Timeline,
  TimelineBasic,
  TimelineItem,
} from '../src/widgets/template/timeline';

describe('Timeline', () => {
  let timeline: Timeline;

  beforeEach(() => {
    timeline = new Timeline('test');
  });

  it('should instantiate correctly', () => {
    expect(timeline).to.be.instanceOf(Timeline);
  });

  describe('add and remove', () => {
    let item: TimelineItem;

    beforeEach(() => {
      const child: TimelineBasic = {
        play: (offset: number): void => {},
        seek: (offset: number): void => {},
        pause: (): void => {},
        duration: () => 5000,
      };
      item = { child, start: 1000, duration: 5000 };
      timeline.add(item);
    });

    it('should add items correctly', () => {
      const addedItem = timeline.items.find(
        (i) =>
          i.child === item.child &&
          i.start === item.start &&
          i.duration === item.duration
      );
      expect(addedItem).to.exist;
    });

    it('should remove items correctly', () => {
      timeline.remove(item);
      expect(timeline.items).to.not.include(item);
    });
  });

  describe('play', () => {
    let clock: SinonFakeTimers;
    let item1: TimelineItemSpy, item2: TimelineItemSpy;

    beforeEach(() => {
      item1 = {
        start: 0,
        duration: 5000,
        child: {
          play: spy(),
          seek: spy(),
          pause: spy(),
          duration: () => 5000, //stub().returns(5000),
        },
      };
      item2 = {
        start: 3000,
        duration: 7000,
        child: {
          play: spy(),
          seek: spy(),
          pause: spy(),
          duration: () => 7000, //stub().returns(7000),
        },
      };
      timeline.add(item1);
      timeline.add(item2);

      // Stub Date.now and setInterval
      stub(Date, 'now').returns(0);
      clock = useFakeTimers();
    });

    afterEach(() => {
      // Restore stubs after each test
      restore();
    });

    it('should play items correctly', async () => {
      expect(timeline.duration()).to.equal(10000);

      timeline.play(0);

      // Advance the fake timer to simulate setInterval
      clock.tick(100);

      expect(timeline.time).to.equal(100);

      expect(item1.child.play.calledOnce).to.be.true;
      expect(item2.child.play.called).to.be.false;

      clock.tick(2800);

      expect(timeline.time).to.equal(2900);

      expect(timeline.isPlaying(item1)).to.be.true;
      expect(timeline.isPlaying(item2)).to.be.false;

      expect(item1.child.play.calledOnce).to.be.true;
      expect(item2.child.play.calledOnce).to.be.false;

      clock.tick(100);

      expect(timeline.time).to.equal(3000);

      expect(timeline.isPlaying(item1)).to.be.true;
      expect(timeline.isPlaying(item2)).to.be.true;

      expect(item1.child.play.calledOnce).to.be.true;
      expect(item2.child.play.calledOnce).to.be.true;

      clock.tick(2000);

      expect(timeline.time).to.equal(5000);

      expect(timeline.isPlaying(item1)).to.be.false;
      expect(timeline.isPlaying(item2)).to.be.true;
    });

    it('should loop correctly', () => {
      timeline.setLoop(true);

      timeline.play(0);

      // Advance the fake timer to simulate setInterval
      // Assuming max duration is 7000 as per previous setup
      clock.tick(100);

      expect(item1.child.play.callCount).to.equal(1);
      expect(item2.child.play.callCount).to.equal(0);

      clock.tick(5000);

      expect(item1.child.play.callCount).to.equal(1);
      expect(item2.child.play.callCount).to.equal(1);

      clock.tick(4900);

      expect(item1.child.play.callCount).to.equal(2);
      expect(item2.child.play.callCount).to.equal(1);

      clock.tick(100);

      expect(item1.child.play.callCount).to.equal(2);
      expect(item2.child.play.callCount).to.equal(1);

      clock.tick(2900);

      expect(item1.child.play.callCount).to.equal(2);
      expect(item2.child.play.callCount).to.equal(2);
    });
  });

  describe('pause', () => {
    let item: TimelineItemSpy;
    let clock: SinonFakeTimers;

    beforeEach(() => {
      item = {
        start: 0,
        duration: 5000,
        child: {
          play: spy(),
          seek: spy(),
          pause: spy(),
          duration: stub().returns(5000),
        },
      };
      timeline.add(item);

      // Stub Date.now and setInterval
      stub(Date, 'now').returns(0);
      clock = useFakeTimers();
    });

    afterEach(() => {
      // Restore stubs after each test
      restore();
    });

    it('should pause items correctly', () => {
      timeline.play(0);
      clock.tick(100); // Advance the clock by 100 ms
      timeline.pause();

      expect(item.child.pause.calledOnce).to.be.true;
    });
  });

  describe('seek', () => {
    let item: TimelineItemSpy;

    beforeEach(() => {
      item = {
        start: 0,
        duration: 5000,
        child: {
          play: spy(),
          seek: spy(),
          pause: spy(),
          duration: stub().returns(5000),
        },
      };
      timeline.add(item);
      timeline.seek(1000);
    });

    it('should seek items correctly', () => {
      expect(item.child.seek.calledWith(1000)).to.be.true;
    });
  });
});

describe('Timeline with child Timeline', () => {
  let timeline: Timeline;
  let childTimeline: Timeline;
  let childTimelineItem: TimelineItem;
  let item1: TimelineItemSpy;
  let item2: TimelineItemSpy;
  let item3: TimelineItemSpy;

  let clock: SinonFakeTimers;

  beforeEach(() => {
    timeline = new Timeline('test parent');
    childTimeline = new Timeline('test child');
    spy(childTimeline, 'play');
    spy(childTimeline, 'seek');
    spy(childTimeline, 'pause');

    item1 = {
      start: 1000,
      duration: 2000,
      child: createStubInstance(Timeline),
    };
    item2 = {
      start: 4000,
      duration: 2000,
      child: createStubInstance(Timeline),
    };
    item3 = {
      start: 1000,
      duration: 3000,
      child: createStubInstance(Timeline),
    };

    childTimeline.add(item1);
    childTimeline.add(item2);
    childTimeline.add(item3);

    childTimelineItem = {
      start: 500,
      duration: 7000,
      child: childTimeline,
    };

    timeline.add(childTimelineItem);

    clock = useFakeTimers();
  });

  afterEach(() => {
    // Restore stubs after each test
    restore();
  });

  it('should add child timeline correctly', () => {
    expect(timeline.items[0].child).to.equal(childTimeline);

    expect(timeline.duration()).to.equal(7500);
  });

  it('should play items in child timeline correctly', () => {
    timeline.play(0);

    clock.tick(500);
    expect(item1.child.play.notCalled).to.be.true;
    expect(item2.child.play.notCalled).to.be.true;
    expect(item3.child.play.notCalled).to.be.true;

    expect((childTimeline.play as SinonSpy).calledOnce).to.be.true;

    clock.tick(500);
    expect(item1.child.play.notCalled).to.be.true;
    expect(item2.child.play.notCalled).to.be.true;
    expect(item3.child.play.notCalled).to.be.true;

    clock.tick(500);
    expect(item1.child.play.calledOnce).to.be.true;
    expect(item2.child.play.notCalled).to.be.true;
    expect(item3.child.play.calledOnce).to.be.true;

    expect(childTimeline.isPlaying(item1)).to.be.true;
    expect(childTimeline.isPlaying(item2)).to.be.false;
    expect(childTimeline.isPlaying(item3)).to.be.true;
    expect(timeline.isPlaying(childTimelineItem)).to.be.true;

    clock.tick(2000);

    clock.tick(999);
    expect(item1.child.play.calledOnce).to.be.true;
    expect(item2.child.play.notCalled).to.be.true;

    expect(childTimeline.isPlaying(item1)).to.be.false;
    expect(childTimeline.isPlaying(item2)).to.be.false;
    expect(childTimeline.isPlaying(item3)).to.be.true;

    clock.tick(1);
    expect(item1.child.play.calledOnce).to.be.true;
    expect(item2.child.play.calledOnce).to.be.true;

    expect(childTimeline.isPlaying(item2)).to.be.true;
    expect(childTimeline.isPlaying(item3)).to.be.false;
  });

  it('should pause items in child timeline correctly', () => {
    timeline.play(0);

    clock.tick(1500);
    timeline.pause();
    expect(item1.child.pause.calledOnce).to.be.true;
  });

  it('should seek items in child timeline correctly', () => {
    timeline.seek(1500); // Seeking into childTimeline's item1
    expect((childTimeline.seek as SinonSpy).getCall(0).args).to.deep.equal([
      1000,
    ]);
    expect((item1.child.seek as SinonSpy).getCall(0).args).to.deep.equal([0]);

    timeline.seek(3500); // Seeking into childTimeline's item2
    expect((item1.child.seek as SinonSpy).getCall(1).args).to.deep.equal([
      2000,
    ]);

    timeline.seek(4500); // Seeking into childTimeline's item2
    expect((childTimeline.seek as SinonSpy).getCall(2).args).to.deep.equal([
      4000,
    ]);
    expect((item2.child.seek as SinonSpy).getCall(0).args).to.deep.equal([0]);

    timeline.seek(6500); // Seeking into childTimeline's item3
    expect((childTimeline.seek as SinonSpy).getCall(3).args).to.deep.equal([
      6000,
    ]);
    expect((item3.child.seek as SinonSpy).getCall(0).args).to.deep.equal([0]);
  });
});

describe('Repeat functionality', () => {
  let timeline: Timeline;
  let item: TimelineItemSpy;
  let clock: SinonFakeTimers;

  beforeEach(() => {
    timeline = new Timeline('test', { duration: 6000 });

    item = {
      start: 1000,
      duration: 2000,
      repeat: true,
      child: {
        play: spy(),
        seek: spy(),
        pause: spy(),
        duration: stub().returns(2000),
      },
    };
    timeline.add(item);

    stub(Date, 'now').returns(0);
    clock = useFakeTimers();
  });

  afterEach(() => {
    restore();
  });

  it('should handle repeat functionality correctly', () => {
    timeline.play(0);

    clock.tick(1000); // Start time
    expect(item.child.play.calledOnce).to.be.true;

    clock.tick(2000); // Reach the end of the item's duration
    expect(item.child.play.callCount).to.equal(1); // Still playing, but not called again

    clock.tick(2000); // Complete the next iteration

    expect(timeline.isPlaying(item)).to.be.true;
    expect(item.child.play.callCount).to.equal(1); // Still playing, but not called again
  });

  it('should hadle seek with repeat correctly', () => {
    timeline.seek(3000); // Seek into the next iteration
    expect(item.child.seek.calledOnce).to.be.true;
    expect(item.child.seek.getCall(0).args[0]).to.equal(0);

    timeline.seek(4000); // Seek into the next iteration
    expect(item.child.seek.callCount).to.equal(2);
    expect(item.child.seek.getCall(1).args[0]).to.equal(1000);
  });
});

describe('remove with multiple items', () => {
  let timeline: Timeline;
  let item1: TimelineItem, item2: TimelineItem, item3: TimelineItem;

  beforeEach(() => {
    timeline = new Timeline('test');

    item1 = {
      start: 0,
      duration: 3000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 3000,
      },
    };
    item2 = {
      start: 1000,
      duration: 4000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 4000,
      },
    };
    item3 = {
      start: 2000,
      duration: 5000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 5000,
      },
    };

    timeline.add(item1);
    timeline.add(item2);
    timeline.add(item3);
  });

  afterEach(() => restore());

  it('should remove the correct item when multiple items exist', () => {
    expect(timeline.items).to.have.lengthOf(3);
    expect(timeline.items).to.include(item1);
    expect(timeline.items).to.include(item2);
    expect(timeline.items).to.include(item3);

    // Remove the middle item
    timeline.remove(item2);

    expect(timeline.items).to.have.lengthOf(2);
    expect(timeline.items).to.include(item1);
    expect(timeline.items).to.not.include(item2);
    expect(timeline.items).to.include(item3);
  });

  it('should remove the first item correctly', () => {
    timeline.remove(item1);

    expect(timeline.items).to.have.lengthOf(2);
    expect(timeline.items).to.not.include(item1);
    expect(timeline.items).to.include(item2);
    expect(timeline.items).to.include(item3);
  });

  it('should remove the last item correctly', () => {
    timeline.remove(item3);

    expect(timeline.items).to.have.lengthOf(2);
    expect(timeline.items).to.include(item1);
    expect(timeline.items).to.include(item2);
    expect(timeline.items).to.not.include(item3);
  });

  it('should not remove anything if item is not in timeline', () => {
    const otherItem: TimelineItem = {
      start: 5000,
      duration: 1000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 1000,
      },
    };

    timeline.remove(otherItem);

    expect(timeline.items).to.have.lengthOf(3);
    expect(timeline.items).to.include(item1);
    expect(timeline.items).to.include(item2);
    expect(timeline.items).to.include(item3);
  });

  it('pauses and detaches an item removed while playing', () => {
    const active: TimelineItemSpy = {
      start: 0,
      duration: 10000,
      child: {
        play: spy(),
        seek: spy(),
        pause: spy(),
        duration: () => 10000,
      },
    };
    timeline.add(active);
    stub(Date, 'now').returns(0);
    const clock = useFakeTimers();

    timeline.play(0);
    clock.tick(100);
    expect(timeline.isPlaying(active)).to.be.true;
    expect(timeline.duration()).to.equal(10000);

    timeline.remove(active);

    expect(active.child.pause.calledOnce).to.be.true;
    expect(timeline.isPlaying(active)).to.be.false;
    expect(timeline.items).to.not.include(active);
    expect(timeline.duration()).to.equal(7000);

    clock.tick(100);
    expect(active.child.play.calledOnce).to.be.true;
    timeline.pause();
  });
});

describe('duration calculation', () => {
  let timeline: Timeline;
  let clock: SinonFakeTimers;

  beforeEach(() => {
    timeline = new Timeline('test');
  });

  afterEach(() => {
    restore();
  });

  it('should include repeat items with explicit duration in duration calculation', () => {
    // Repeat items with explicit duration should contribute (one loop cycle)
    const normalItem: TimelineItem = {
      start: 0,
      duration: 5000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 5000,
      },
    };
    const repeatItem: TimelineItem = {
      start: 1000,
      duration: 8000, // Explicit duration represents one loop cycle
      repeat: true,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 8000,
      },
    };

    timeline.add(normalItem);
    timeline.add(repeatItem);

    // Duration should be 9000 (repeatItem at 1000 + 8000 is longer than normalItem at 5000)
    // Repeat items with explicit duration represent one loop cycle
    expect(timeline.duration()).to.equal(9000);
  });

  it('should not include repeat items without explicit duration in duration calculation', () => {
    // Repeat items without explicit duration play indefinitely
    const normalItem: TimelineItem = {
      start: 0,
      duration: 5000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 8000, // child duration, but no item.duration
      },
    };
    const repeatItemNoDuration: TimelineItem = {
      start: 1000,
      repeat: true,
      // No explicit duration - plays indefinitely
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 10000, // Should be ignored for repeat items
      },
    };

    timeline.add(normalItem);
    timeline.add(repeatItemNoDuration);

    // Duration should be 5000 (from normalItem), repeat item without explicit duration is ignored
    expect(timeline.duration()).to.equal(5000);
  });

  it('should use timeline opts.duration when set, ignoring items', () => {
    const timelineWithDuration = new Timeline('test-with-duration', {
      duration: 10000,
    });

    const item: TimelineItem = {
      start: 0,
      duration: 5000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 5000,
      },
    };

    timelineWithDuration.add(item);

    // Should use opts.duration, not calculated duration
    expect(timelineWithDuration.duration()).to.equal(10000);
  });

  it('should calculate duration correctly with items in different states', () => {
    const item1: TimelineItemSpy = {
      start: 0,
      duration: 5000,
      child: {
        play: spy(),
        seek: spy(),
        pause: spy(),
        duration: () => 5000,
      },
    };
    const item2: TimelineItemSpy = {
      start: 3000,
      duration: 7000,
      child: {
        play: spy(),
        seek: spy(),
        pause: spy(),
        duration: () => 7000,
      },
    };

    timeline.add(item1);
    timeline.add(item2);

    // Initially, all items are in 'items' array
    expect(timeline.duration()).to.equal(10000);

    stub(Date, 'now').returns(0);
    clock = useFakeTimers();

    timeline.play(0);

    // After playing, item1 should be in 'playing' set
    clock.tick(100);
    expect(timeline.duration()).to.equal(10000); // Should still be 10000, not 15000

    // After item1 ends and item2 is still playing
    clock.tick(5000); // Now at 5100ms
    expect(timeline.duration()).to.equal(10000); // Should still be 10000

    timeline.pause();
  });

  it('should return max end time, not sum of durations', () => {
    // This test specifically catches the bug where + was used instead of Math.max
    const item1: TimelineItem = {
      start: 0,
      duration: 5000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 5000,
      },
    };
    const item2: TimelineItem = {
      start: 0, // Both start at 0 (parallel items)
      duration: 3000,
      child: {
        play: () => {},
        seek: () => {},
        pause: () => {},
        duration: () => 3000,
      },
    };

    timeline.add(item1);
    timeline.add(item2);

    // Duration should be max(5000, 3000) = 5000, not 5000 + 3000 = 8000
    expect(timeline.duration()).to.equal(5000);
  });
});

describe('Seeking GSAP timelines', () => {
  it('applies zero-duration steps when seeking a fresh timeline to 0', async () => {
    const { gsap } = await import('gsap');
    const target = { opacity: 1, scale: 1 };
    // A page hidden until its turn, and an entrance that starts hidden.
    const child = gsap.timeline({ paused: true, repeat: -1 });
    child
      .set(target, { opacity: 0 })
      .to(target, { opacity: 1, delay: 10, duration: 1, ease: 'none' });
    child.from(target, { scale: 0, duration: 1 }, 0);

    const timeline = new Timeline('test');
    timeline.add({ start: 0, child: child as any });
    timeline.seek(0);

    expect(target.opacity).to.equal(0);
    expect(target.scale).to.equal(0);

    timeline.seek(10500);
    expect(target.opacity).to.be.closeTo(0.5, 0.01);
    expect(target.scale).to.equal(1);
  });
});

describe('GSAP timelines added after positioning', () => {
  let gsap: typeof import('gsap').gsap;
  before(async () => {
    gsap = (await import('gsap')).gsap;
  });
  afterEach(() => restore());

  // A page hidden from 0 until its turn at 10 s. Not returned from an async
  // function: GSAP timelines are thenables that resolve on completion.
  const pagedChild = (target: { opacity: number }) =>
    gsap
      .timeline({ paused: true })
      .set(target, { opacity: 0 })
      .to(target, { opacity: 1, delay: 10, duration: 1, ease: 'none' });

  it('shows the current frame of an item added while paused', async () => {
    const timeline = new Timeline('test');
    timeline.seek(10500);

    const target = { opacity: 1 };
    timeline.add({ start: 0, child: pagedChild(target) as any });
    expect(target.opacity).to.be.closeTo(0.5, 0.01);

    const early = { opacity: 1 };
    timeline.seek(0);
    timeline.add({ start: 0, child: pagedChild(early) as any });
    expect(early.opacity).to.equal(0);
  });

  it('starts an item added while playing at the playback position', async () => {
    const now = stub(Date, 'now').returns(0);
    const clock = useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const timeline = new Timeline('test', { duration: 20000 });
    timeline.play(0);
    now.returns(10500);

    const target = { opacity: 1 };
    const child = pagedChild(target);
    // Really playing would wake gsap's ticker, which then ticks on into
    // later specs that swap the global window.
    const play = stub(child, 'play');
    timeline.add({ start: 0, child: child as any });
    // Right away, not only on the next tick.
    expect(target.opacity).to.be.closeTo(0.5, 0.01);

    clock.tick(100);
    expect(play.calledOnce).to.equal(true);
    expect(child.time()).to.be.closeTo(10.5, 0.01);
    timeline.pause();
  });

  it('leaves items added before the first seek or play alone', async () => {
    const timeline = new Timeline('test');
    const target = { opacity: 1 };
    timeline.add({ start: 0, child: pagedChild(target) as any });
    expect(target.opacity).to.equal(1);
  });

  it('leaves items mounted after an unload alone until positioned again', async () => {
    // A widget shown again reuses its stopped timeline: the new mount must
    // not show the frame where the previous show ended.
    const timeline = new Timeline('test');
    timeline.seek(10500);
    const first = { start: 0, child: pagedChild({ opacity: 1 }) as any };
    timeline.add(first);
    timeline.reset();
    timeline.remove(first);

    const target = { opacity: 1 };
    timeline.add({ start: 0, child: pagedChild(target) as any });
    expect(target.opacity).to.equal(1);

    timeline.seek(0);
    expect(target.opacity).to.equal(0);
  });
});

describe('Children added after positioning', () => {
  afterEach(() => restore());

  const plainChild = (duration = 20000) => ({
    play: spy(),
    seek: spy(),
    pause: spy(),
    duration: () => duration,
  });

  it('seeks any child added while paused, without playing it', () => {
    // E.g. a video or a nested timeline mounted by a `when` branch.
    const timeline = new Timeline('test');
    timeline.seek(4000);

    const child = plainChild();
    timeline.add({ start: 0, child });
    expect(child.seek.calledOnceWithExactly(4000)).to.equal(true);
    expect(child.play.called).to.equal(false);

    const later = plainChild();
    timeline.add({ start: 6000, child: later });
    expect(later.seek.called).to.equal(false);
  });

  it('keeps the position when the only child is swapped while paused', async () => {
    // A `when` branch that toggles removes its children before adding the
    // new ones: the timeline is empty for a moment but still positioned.
    const { gsap } = await import('gsap');
    const timeline = new Timeline('test');
    timeline.seek(4000);
    const first = { start: 0, child: plainChild() };
    timeline.add(first);
    timeline.remove(first);

    const child = plainChild();
    timeline.add({ start: 0, child });
    expect(child.seek.calledOnceWithExactly(4000)).to.equal(true);

    const target = { x: 0 };
    timeline.add({
      start: 0,
      child: gsap
        .timeline({ paused: true })
        .to(target, { x: 10, duration: 10, ease: 'none' }) as any,
    });
    expect(target.x).to.be.closeTo(4, 0.01);
  });

  it('leaves children added before positioning or after a reset alone', () => {
    const timeline = new Timeline('test');
    const early = plainChild();
    timeline.add({ start: 0, child: early });
    expect(early.seek.called).to.equal(false);

    timeline.seek(4000);
    timeline.reset();
    const child = plainChild();
    timeline.add({ start: 0, child });
    expect(child.seek.called).to.equal(false);
  });

  it('keeps the paused position in an empty nested timeline for children added later', () => {
    // E.g. a layout registers its timeline before its containers mount.
    const timeline = new Timeline('test');
    timeline.seek(4000);
    const nested = new Timeline('nested');
    timeline.add({ start: 1000, child: nested, repeat: true });

    const child = plainChild();
    nested.add({ start: 0, child });
    expect(child.seek.calledOnceWithExactly(3000)).to.equal(true);
  });

  it('seeks again through a seek wrapper installed after registering', async () => {
    // E.g. a layout container wraps its seek to move its playlist.
    const timeline = new Timeline('test');
    timeline.seek(4000);
    const nested = new Timeline('nested');
    timeline.add({ start: 0, child: nested, repeat: true });
    const wrapped = spy();
    nested.seek = wrapped;

    const unchanged = plainChild();
    timeline.add({ start: 0, child: unchanged });

    await Promise.resolve();
    expect(wrapped.calledOnceWithExactly(4000)).to.equal(true);
    expect(unchanged.seek.calledOnce).to.equal(true);
  });

  it('plays a child added while playing on the next tick, without seeking', () => {
    // A video seeks itself when played, so an extra seek would only make
    // a player controller do the work twice.
    const now = stub(Date, 'now').returns(0);
    const clock = useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const timeline = new Timeline('test', { duration: 20000 });
    timeline.play(0);
    now.returns(4000);

    const child = plainChild();
    timeline.add({ start: 0, child });
    expect(child.seek.called).to.equal(false);
    expect(child.play.called).to.equal(false);

    clock.tick(100);
    expect(child.play.calledOnceWithExactly(4000)).to.equal(true);
    expect(child.seek.called).to.equal(false);
    timeline.pause();
  });

  it('seeks a repeating child without its own duration into its cycle', () => {
    // E.g. a layout zone: registered as repeating, timed by its playlist.
    const timeline = new Timeline('test');
    const zone = plainChild(3000);
    timeline.add({ start: 0, child: zone, repeat: true });
    timeline.seek(4000);
    expect(zone.seek.calledOnceWithExactly(1000)).to.equal(true);
  });

  it('plays a nested timeline without a known end from the offset', () => {
    // E.g. a layout whose zones repeat, resumed after a seek.
    const now = stub(Date, 'now').returns(0);
    const clock = useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const timeline = new Timeline('test', { loop: true });
    const nested = new Timeline('nested', { loop: true });
    timeline.add({ start: 0, child: nested, repeat: true });
    const zone = plainChild(3000);
    nested.add({ start: 0, child: zone, repeat: true });

    timeline.play(4000);
    expect(zone.play.calledOnceWithExactly(1000)).to.equal(true);
    timeline.pause();
    clock.restore();
    now.restore();
  });
});

describe('Nested timelines started outside the parent tick', () => {
  let clock: SinonFakeTimers;

  beforeEach(() => {
    clock = useFakeTimers();
  });

  afterEach(() => {
    clock.restore();
  });

  const setup = () => {
    const parent = new Timeline('parent');
    const child = new Timeline('child');
    const item: TimelineItem = { start: 0, repeat: true, child };
    parent.play(0);
    parent.add(item);
    // A layout mounted under a running parent starts its own timeline.
    child.play(0);
    return { parent, child, item };
  };

  it('stops a running child timeline that is removed before the next tick', () => {
    const { parent, child, item } = setup();

    parent.remove(item);

    expect(child.isRunning()).to.equal(false);
    parent.pause();
  });

  it('stops a running child timeline when the parent pauses before the next tick', () => {
    const { parent, child } = setup();

    parent.pause();

    expect(child.isRunning()).to.equal(false);
  });
});
