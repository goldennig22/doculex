import { describe, expect, it } from 'vitest';
import { reviewPatchSchema } from '../../src/utils/schemas';

// The citation actions of PATCH /api/decisions/:id (§10 A6): what is refused before any database work.
const add = (patch: Record<string, unknown>) => reviewPatchSchema.safeParse({
  citations: [{ action: 'add', actCode: 'AUDCG', actVersion: '2010', articleRef: '7', rawText: "l'article 7 de l'AUDCG", ...patch }],
});

describe('reviewPatchSchema: citations', () => {
  it('accepts a version from the act table, or none', () => {
    expect(add({}).success).toBe(true);
    expect(add({ actVersion: null }).success).toBe(true);
  });

  it('refuses a version the act never had, and an unknown act', () => {
    expect(add({ actVersion: '1999' }).success).toBe(false);
    expect(add({ actCode: 'CODE_CIVIL' }).success).toBe(false);
  });

  it('normalises the article like the article route ("1er" is "1") and refuses an empty raw text', () => {
    const parsed = add({ articleRef: '1er' });
    expect(parsed.success && parsed.data.citations?.[0]).toMatchObject({ articleRef: '1' });
    expect(add({ rawText: '  ' }).success).toBe(false);
  });

  it('remove and correct need the link id', () => {
    expect(reviewPatchSchema.safeParse({ citations: [{ action: 'remove' }] }).success).toBe(false);
    expect(reviewPatchSchema.safeParse({
      citations: [{ action: 'correct', id: '8d1f0c2e-4b7a-4e19-9c3d-5a6b7c8d9e0f', actCode: 'AUDCG', actVersion: '2010', articleRef: '7' }],
    }).success).toBe(true);
  });
});
