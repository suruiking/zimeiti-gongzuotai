import { inspectRecentVideos } from '../../browser-extension/extension/workbench-metrics.js';

const name = 'Zolytech Workbench WeChat metrics';
const origin = 'https://channels.weixin.qq.com';

export async function runWechatMetrics(openOnly = false) {
  const existing = (await listTaskSpaces()).find(space => space.name === name);
  const task = !existing ? await taskSpace(name)
    : existing.ownership === 'agentDelegatedToUser' ? await takeOverTaskSpace(existing.id)
    : existing.ownership === 'user' ? await claimTaskSpace(existing.id)
    : await taskSpace(existing.id);
  const tabs = await task.tabs();
  const visibleHome = existing?.ownership === 'user' && tabs.find(tab =>
    tab.url.startsWith(origin + '/platform') || tab.url.startsWith(origin + '/login'));
  const kept = visibleHome
    ? visibleHome.label ? task.page(visibleHome.label) : await task.adopt(visibleHome.page)
    : undefined;
  const page = kept ? openOnly ? kept : await task.newPage()
    : (await task.pages())[0] ?? (tabs[0] ? await task.adopt(tabs[0].page) : await task.newPage());
  let handedOff = false;
  let response = { state: 'unavailable' };

  try {
    if (openOnly && kept) await kept.cdp('Page.bringToFront');
    else await page.goto(origin + '/platform', { waitUntil: 'domcontentloaded', timeout: 15000 });
    if (openOnly) {
      response = { state: 'opened' };
    } else {
      const deadline = Date.now() + 16000;
      while (Date.now() < deadline) {
        const url = new URL(await page.url());
        const redirectedToLogin = url.origin !== origin || /\/(?:login|signin)(?:\/|$)/i.test(url.pathname);
        const view = redirectedToLogin ? null : await page.evaluate(inspectRecentVideos);
        if (redirectedToLogin || view?.login) {
          await task.handOff();
          handedOff = true;
          response = { state: 'login' };
          break;
        }
        if (view?.videos.length) {
          response = { state: 'done', videos: view.videos };
          break;
        }
        if (view?.found) response = { state: 'empty' };
        await page.waitForTimeout(350);
      }
    }
  } catch (error) {
    if (error.name !== 'PageNavigationTimeoutError' && !String(error).includes('page.goto timed out')) throw error;
    response = { state: 'navigation_timeout' };
  } finally {
    if (!handedOff) await task.finish({ keep: kept ? [kept.label] : openOnly && response.state === 'opened' ? [page.label] : [] });
  }

  console.log('WORKBENCH_METRICS ' + JSON.stringify(response));
}
