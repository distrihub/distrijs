// Exercise the built example, including the app's own callbacks. The fixed
// pictures in screens.mjs exercise the components in isolation instead.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
let browser;
try {
  browser = await chromium.launch();
  for (const width of [1280, 390]) {
    const phone = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: 900 }, hasTouch: phone, timezoneId: 'UTC', locale: 'en-GB', reducedMotion: 'reduce',
    });
    await page.clock.setFixedTime(new Date('2026-12-18T15:42:20Z'));
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
    page.setDefaultTimeout(7000);
    const part = name => page.getByTestId('conversation-' + name);
    const open = async name => {
      await page.goto(`${base}/?page=${name}&theme=${phone ? 'light' : 'dark'}`);
      await page.getByTestId('page-' + name).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} overflows ${width}`);
    };
    const send = async (text, where = page) => {
      const input = where.getByTestId('box');
      await input.fill(text);
      await input.press('Enter');
      await where.getByText(text, { exact: true }).waitFor();
      assert.equal(await input.inputValue(), '');
    };
    const capture = async name => {
      if (process.env.CONVERSATION_EVIDENCE) await page.screenshot({
        path: `${process.env.CONVERSATION_EVIDENCE}/${name}-${width}.png`, animations: 'disabled',
      });
    };

    await open('channel');
    await send('Keep this channel message');
    await part('ask-aside-t-m10:e-m10').click();
    await part('ask-approve-t-m11:e-m11').click();
    await part('ask-back-t-m10:e-m10').click();
    await part('ask-option-t-m10:e-m10-List').click();
    await page.getByText('Keep this channel message').waitFor();
    assert.equal(await part('ask-approve-t-m11:e-m11').count(), 0);
    await page.getByText(/Ana Duarte: List/).waitFor();
    await part('replies-m2').click();
    await send('A reply in the thread', part('thread'));
    await part(phone ? 'thread-back' : 'thread-close').click();
    await part('replies-m2').click();
    await part('thread').getByText('A reply in the thread').waitFor();
    await capture('thread');

    await open('direct');
    await send('Is the test green?');
    await capture('queued');
    await part('tools').first().click();
    await part('call').first().getByRole('button').click();
    await part('call-open').getByText('line 180', { exact: false }).waitFor();
    await capture('direct');

    // An untrusted picture stays a link. Intercept even a size probe so this
    // test never contacts another host if inline loading regresses.
    const imageRequests = [];
    await page.route('https://media.example/**', route => {
      imageRequests.push(route.request().url());
      return route.abort();
    });
    await page.getByTestId('box').fill('![Review image](https://media.example/review.png)');
    await page.getByTestId('box').press('Enter');
    await page.getByRole('link', { name: 'Review image' }).waitFor();
    assert.equal(await page.getByTestId('md-image').count(), 0);

    await open('transcript');
    await send('Please check the diff');
    await part('arrived').click();
    await page.getByText('It also happens in the search.').waitFor();
    await part('tools').nth(1).click();
    await part('call').first().getByRole('button').click();
    await part('call-open').getByText(/expected 640, got 0/).waitFor();
    await capture('transcript');
    await part('interrupt').click();
    await page.getByText('Scout · interrupted', { exact: false }).waitFor();
    await part('tools').last().click();
    await part('call').last().getByText('Interrupted').waitFor();
    await part('agents').click();
    await part('agents-a2').waitFor();

    await open('states');
    for (const name of ['empty', 'error', 'behind', 'partly', 'again-w2']) await part(name).waitFor();
    await open('markdown');
    await page.getByTestId('md-table').waitFor();
    assert.equal(await page.getByTestId('code-block').count(), 2);
    assert.deepEqual(imageRequests, []);
    assert.deepEqual(errors, []);
    console.log(`Passed channel, thread, direct, transcript, states and Markdown at ${width}px`);
    await page.close();
  }
} finally {
  await browser?.close();
  server.httpServer.close();
}
