// The adoption contract every entity that finds existing resources keeps,
// as three offline tests a package registers with one call:
//
//   adoptionContract("an S3 bucket", {
//       entity: Bucket, definition: BUCKET,
//       setup: (t) => { aws(t); t.use(s3); },
//       foreign: (t) => addBucket(t, "my-bucket"),      // someone else's, same name
//       exists: (t) => hasBucket(t, "my-bucket"),
//       writes: (t) => s3State(t).changes.length,       // calls that change something
//       loseCreate: (t) => s3State(t).loseNext("CreateBucket"),
//   });
//
// 1. Someone else's resource with the definition's name is refused, with an
//    error that says adopt: true, and nothing is changed.
// 2. With adopt: true it is used as it is: state.existing is true, and
//    create, update and delete change nothing and leave it in place.
// 3. A create whose answer is lost after it went through leaves a resource
//    that is this entity's: found again, not refused, not adopted, and
//    deleted with the entity. (Left out when loseCreate is.)
// See doc/resilience.md, "Resources that exist already".
import { test, expect, Test } from "monk/test";

export interface AdoptionContract<D> {
    /** The entity class. */
    entity: any;
    /** A definition whose resource the fakes can plant (no adopt). */
    definition: D;
    /** Providers and fakes, as the package's other tests set them up. */
    setup: (t: Test) => void;
    /** Plants someone else's resource under the definition's name or key. */
    foreign: (t: Test) => void;
    /** Whether the resource the definition names exists in the fakes. */
    exists: (t: Test) => boolean;
    /** How many changing calls (create, update, tag, delete...) the fakes have seen. */
    writes: (t: Test) => number;
    /** Makes the next create go through but its answer get lost. */
    loseCreate?: (t: Test) => void;
}

export function adoptionContract<D>(what: string, c: AdoptionContract<D>): void {
    test(`adoption: ${what} someone else made is refused without adopt: true`, (t) => {
        c.setup(t);
        c.foreign(t);
        const before = c.writes(t);
        const e = t.entity(c.entity, c.definition);
        expect(() => e.create()).toThrow(/adopt: true/);
        expect(c.writes(t)).toBe(before);
        expect(c.exists(t)).toBe(true);
    });

    test(`adoption: ${what} someone else made is used as it is with adopt: true`, (t) => {
        c.setup(t);
        c.foreign(t);
        const before = c.writes(t);
        const e = t.entity(c.entity, { ...c.definition, adopt: true });
        e.create();
        expect(e.state.existing).toBe(true);
        e.update();
        e.delete();
        expect(c.writes(t)).toBe(before);
        expect(c.exists(t)).toBe(true);
    }, { explore: false });

    if (c.loseCreate) {
        const lose = c.loseCreate;
        test(`adoption: ${what} whose create answer was lost is this entity's`, (t) => {
            c.setup(t);
            lose(t);
            const e = t.entity(c.entity, c.definition);
            e.create();
            expect(e.state.existing ?? false).toBe(false);
            expect(c.exists(t)).toBe(true);
            e.delete();
        }, { explore: false });
    }
}
