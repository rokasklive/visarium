import { describe, expect, it } from 'vitest';
import { checklistHtml } from './layout';

describe('checklistHtml', () => {
  it('keeps every value inert, the state included', () => {
    const evil = 'x"><img src=x onerror=alert(1)>';
    const root = document.createElement('div');
    root.innerHTML = checklistHtml(evil, [{ id: 't1', text: evil, state: evil }]);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('li')?.getAttribute('class')).toBe(evil);
    expect(root.querySelector('.vo-text')?.textContent).toBe(evil);
  });

  it('counts what is done, and says so when there is no title or task', () => {
    const root = document.createElement('div');
    root.innerHTML = checklistHtml('Trip', [
      { id: 't1', text: 'a', state: 'done' },
      { id: 't2', text: 'b', state: 'todo' },
    ]);
    expect(root.querySelector('.vo-count')?.textContent).toBe('1/2');
    root.innerHTML = checklistHtml('', []);
    expect(root.querySelector('[data-title]')?.textContent).toBe('Untitled checklist');
    expect(root.querySelector('.vo-empty')).not.toBeNull();
    expect(root.querySelector('.vo-count')).toBeNull();
  });
});
