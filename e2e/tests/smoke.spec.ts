import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const MUN_COORDS = { latitude: 47.5738, longitude: -52.7351 };

async function stubExternalGoogleMaps(context: BrowserContext): Promise<void> {
  await context.route('**/*maps.googleapis.com/**', (route) => route.abort());
  await context.route('**/*maps.gstatic.com/**', (route) => route.abort());
}

function getMetricValue(card: ReturnType<Page['locator']>, label: string) {
  return card
    .locator('.metric-box', {
      has: card.page().locator('.metric-label', { hasText: new RegExp(`^${label}$`) }),
    })
    .locator('.metric-value');
}

test.describe.serial('Hariat Nav AI — Headless Chromium E2E Smoke Suite (FIXTURE)', () => {
  let context: BrowserContext;
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({
      geolocation: MUN_COORDS,
      permissions: ['geolocation'],
    });
    await stubExternalGoogleMaps(context);

    page = await context.newPage();
    await page.goto('/');

    // Confirm server is strictly running in FIXTURE mode (never calling live Google/OpenAI)
    await expect(page.locator('.app-header')).toContainText('MAPS: FIXTURE');
    await expect(page.locator('.app-header')).toContainText('LLM: FIXTURE');
  });

  test.afterAll(async () => {
    await context.close();
  });

  test('E2E-01: Preview-to-Active Accessibility & Distance Parity', async () => {
    // Demo-login as alice
    await page.getByRole('button', { name: 'Sign in as Alice' }).click();
    await expect(page.locator('.user-pill')).toContainText('(alice)');

    // Use Browser GPS (mocked to MUN: 47.5738, -52.7351)
    await page.getByRole('button', { name: 'Use Browser GPS' }).click();
    const originCard = page.locator('.selected-place', {
      has: page.locator('.marker-origin'),
    });
    await expect(originCard).toBeVisible();
    await expect(originCard).toContainText('GPS');
    await expect(originCard).toContainText(/Memorial University/i);

    // Plan verified multi-stop AI trip
    await page.locator('#ai-prompt-input').fill('Avalon Mall with gas & coffee');
    await page.getByRole('button', { name: 'Plan with AI' }).click();

    const previewCard = page.locator('section[aria-label="Route Preview"]');
    await expect(previewCard).toBeVisible();

    // Assert reconciled total distance & per-leg sum parity
    const previewDistanceText = (await getMetricValue(previewCard, 'Distance').innerText()).trim();
    expect(previewDistanceText).toMatch(/^\d+\.\d km$/);

    const legStats = await previewCard.locator('.legs-list .leg-stats').allInnerTexts();
    expect(legStats.length).toBeGreaterThanOrEqual(2);
    const legTenthsSum = legStats.reduce((sum, text) => {
      const m = text.match(/^(\d+\.\d)\s*km/);
      expect(m, `Expected leg distance in "${text}"`).not.toBeNull();
      return sum + Math.round(parseFloat(m![1]) * 10);
    }, 0);
    const totalTenths = Math.round(parseFloat(previewDistanceText) * 10);
    expect(legTenthsSum).toBe(totalTenths);

    // Assert Access: badges on preview stops and destination
    const previewAccessBadges = previewCard.locator('.active-waypoints .badge', {
      hasText: /^Access:/,
    });
    expect(await previewAccessBadges.count()).toBeGreaterThanOrEqual(3);

    const previewDestRow = previewCard.locator('.active-waypoints li', {
      has: page.locator('.marker-dest'),
    });
    await expect(previewDestRow).toContainText('Avalon Mall');
    const previewDestAccessText = (
      await previewDestRow.locator('.badge', { hasText: /^Access:/ }).innerText()
    ).trim();
    expect(previewDestAccessText).toBe('Access: Accessible');

    // Confirm Trip and verify Active Trip parity
    await previewCard.getByRole('button', { name: 'Confirm Trip' }).click();
    await expect(previewCard).toBeHidden();

    const activeCard = page.locator('section[aria-label="Active Trip"]');
    await expect(activeCard).toBeVisible();
    await expect(getMetricValue(activeCard, 'Distance')).toHaveText(previewDistanceText);

    const activeDestRow = activeCard.locator('.active-waypoints li', {
      has: page.locator('.marker-dest'),
    });
    await expect(activeDestRow).toContainText('Avalon Mall');
    await expect(
      activeDestRow.locator('.badge', { hasText: /^Access:/ })
    ).toHaveText(previewDestAccessText);
  });

  test('E2E-02: Multi-User UI State Isolation (Alice -> Bob)', async () => {
    const dirtyPrompt = 'Alice private secret errand — must not leak to Bob';

    // Ensure Alice has dirty AI prompt text and opens History & Saved / Prefs & Privacy
    await page.getByRole('tab', { name: 'Plan' }).click();
    await page.locator('#ai-prompt-input').fill(dirtyPrompt);
    await expect(page.locator('#ai-prompt-input')).toHaveValue(dirtyPrompt);

    await page.getByRole('tab', { name: 'History & Saved' }).click();
    await expect(page.getByRole('heading', { name: 'Saved Addresses' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Opt-In Trip History' })).toBeVisible();

    await page.getByRole('tab', { name: 'Prefs & Privacy' }).click();
    await expect(page.getByRole('heading', { name: 'Privacy & Data Controls' })).toBeVisible();
    const privacyCard = page.locator('section.card', {
      has: page.getByRole('heading', { name: 'Privacy & Data Controls' }),
    });
    await expect(getMetricValue(privacyCard, 'Active Trip')).toHaveText('Yes');

    // Log out as Alice and demo-login as Bob
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to Plan a Route' })).toBeVisible();

    await page.getByRole('button', { name: 'Sign in as Bob' }).click();
    await expect(page.locator('.user-pill')).toContainText('(bob)');
    await expect(page.locator('.user-pill')).not.toContainText('(alice)');

    // Assert Alice's dirty prompt, preview, and active trip are wiped from DOM
    await expect(page.getByRole('tab', { name: 'Plan' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#ai-prompt-input')).toHaveValue('');
    await expect(page.locator('section[aria-label="Route Preview"]')).toHaveCount(0);

    const activeCard = page.locator('section[aria-label="Active Trip"]');
    await expect(activeCard).toContainText('No active trip.');
    await expect(activeCard).not.toContainText('Avalon Mall');

    // Verify Alice's personal saved state is not visible in Bob's History & Saved or Prefs & Privacy
    await page.getByRole('tab', { name: 'History & Saved' }).click();
    await expect(page.getByRole('heading', { name: 'Opt-In Trip History' })).toBeVisible();
    await expect(page.locator('main')).not.toContainText(dirtyPrompt);
    await expect(page.locator('main')).not.toContainText('Avalon Mall');

    await page.getByRole('tab', { name: 'Prefs & Privacy' }).click();
    const bobPrivacyCard = page.locator('section.card', {
      has: page.getByRole('heading', { name: 'Privacy & Data Controls' }),
    });
    await expect(getMetricValue(bobPrivacyCard, 'Active Trip')).toHaveText('No');
  });

  test('E2E-03: AI_TIMEOUT Bounded Fallback & Instant Click State', async () => {
    // Switch back to Alice cleanly and set GPS origin
    await page.getByRole('button', { name: 'Alice', exact: true }).click();
    await expect(page.locator('.user-pill')).toContainText('(alice)');

    await page.getByRole('tab', { name: 'Plan' }).click();
    await page.getByRole('button', { name: 'Use Browser GPS' }).click();
    await expect(
      page.locator('.selected-place', { has: page.locator('.marker-origin') })
    ).toBeVisible();

    // Step 1: Discover verified mall candidates via clarification so timeout preserves real candidateRefs
    const rawPrompt = 'Take me to the mall';
    await page.locator('#ai-prompt-input').fill(rawPrompt);
    await page.getByRole('button', { name: 'Plan with AI' }).click();

    const clarifyBox = page.locator('[aria-label="AI Clarification"]');
    await expect(clarifyBox).toBeVisible();
    await expect(clarifyBox).toContainText('Avalon Mall');

    // Step 2: Submit __SIMULATE_TIMEOUT__ in AI Assistant
    await clarifyBox.getByLabel('Clarification reply').fill('__SIMULATE_TIMEOUT__');
    await clarifyBox.getByRole('button', { name: 'Reply' }).click();

    // Assert AI Planner Fallback (AI_TIMEOUT) banner renders once with no duplicated sentence
    const fallbackBanner = page.locator('.alert.alert-warn', {
      hasText: 'AI Planner Fallback (AI_TIMEOUT)',
    });
    await expect(fallbackBanner).toHaveCount(1);
    await expect(fallbackBanner).toBeVisible();

    const bannerParagraphText = (await fallbackBanner.locator('p').innerText()).trim();
    expect(bannerParagraphText).toContain('AI trip planning timed out.');
    const timeoutSentenceOccurrences =
      bannerParagraphText.match(/AI trip planning timed out\./g)?.length ?? 0;
    expect(timeoutSentenceOccurrences).toBe(1);

    // Assert automatic switch to Manual Multi-Stop
    await expect(page.locator('.mode-btn-active')).toHaveText('Manual Multi-Stop');

    // Assert .fallback-candidates-list is bounded & scrollable (overflow-y: auto, finite max-height)
    const fallbackList = page.locator('.fallback-candidates-list');
    await expect(fallbackList).toBeVisible();
    const listStyles = await fallbackList.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        overflowY: style.overflowY,
        maxHeight: style.maxHeight,
      };
    });
    expect(listStyles.overflowY).toBe('auto');
    expect(listStyles.maxHeight).not.toBe('none');
    expect(parseFloat(listStyles.maxHeight)).toBeGreaterThan(0);
    expect(parseFloat(listStyles.maxHeight)).toBeLessThanOrEqual(300);

    // Verify stale raw prompt was initially preserved in Verified Destination input
    const destInput = page.locator('#dest-search-input');
    await expect(destInput).toHaveValue(rawPrompt);

    // Click Dest on first candidate and assert instant click state + cleared input + populated card
    const firstCandidateItem = fallbackList.locator('.candidate-item').first();
    const firstCandidateLabel = (
      await firstCandidateItem.locator('.candidate-name').innerText()
    )
      .split('Access:')[0]
      .trim();
    const destBtn = firstCandidateItem.getByRole('button', { name: 'Dest', exact: true });
    await destBtn.click();

    const checkedDestBtn = firstCandidateItem.getByRole('button', { name: 'Dest ✓', exact: true });
    await expect(checkedDestBtn).toBeVisible();
    await expect(checkedDestBtn).toBeDisabled();
    await expect(checkedDestBtn).toHaveAttribute('aria-pressed', 'true');

    // Stale raw prompt is cleared from Verified Destination input
    await expect(destInput).toHaveValue('');

    // Selected verified destination card is populated
    const selectedDestCard = page.locator('.selected-place', {
      has: page.locator('.marker-dest'),
    });
    await expect(selectedDestCard).toBeVisible();
    await expect(selectedDestCard).toContainText(firstCandidateLabel);
    await expect(selectedDestCard.locator('.badge', { hasText: /^Access:/ })).toBeVisible();
  });

  test('E2E-04: Opt-In History & Privacy Purge Flow', async () => {
    // Still signed in as Alice with GPS origin already set; switch back to AI Assistant
    await expect(page.locator('.user-pill')).toContainText('(alice)');
    await page.getByRole('button', { name: 'AI Assistant', exact: true }).click();

    await page.locator('#ai-prompt-input').fill('Avalon Mall with gas & coffee');
    await page.getByRole('button', { name: 'Plan with AI' }).click();

    const previewCard = page.locator('section[aria-label="Route Preview"]');
    await expect(previewCard).toBeVisible();

    // Opt in to trip history before confirming
    const historyOptInCheckbox = previewCard.getByLabel(/Save trip to history \(opt-in/i);
    await historyOptInCheckbox.check();
    await expect(historyOptInCheckbox).toBeChecked();

    await previewCard.getByRole('button', { name: 'Confirm Trip' }).click();
    await expect(previewCard).toBeHidden();

    // Complete the active trip
    const activeCard = page.locator('section[aria-label="Active Trip"]');
    await expect(getMetricValue(activeCard, 'History')).toHaveText('Opted in');
    await activeCard.getByRole('button', { name: 'Complete Trip' }).click();
    await expect(activeCard).toContainText('No active trip.');

    // Verify completed trip appears in History & Saved
    await page.getByRole('tab', { name: 'History & Saved' }).click();
    const historySection = page.locator('section.card', {
      has: page.getByRole('heading', { name: 'Opt-In Trip History' }),
    });
    const historyCards = historySection.locator('.history-card');
    await expect(historyCards.first()).toBeVisible();
    expect(await historyCards.count()).toBeGreaterThanOrEqual(1);
    await expect(historyCards.first()).toContainText('COMPLETED');
    await expect(historyCards.first()).toContainText('Avalon Mall');

    // Execute full privacy data deletion in Prefs & Privacy
    await page.getByRole('tab', { name: 'Prefs & Privacy' }).click();
    const privacyCard = page.locator('section.card', {
      has: page.getByRole('heading', { name: 'Privacy & Data Controls' }),
    });
    const historyCountBeforePurge = Number(
      (await getMetricValue(privacyCard, 'History Trips').innerText()).trim()
    );
    expect(historyCountBeforePurge).toBeGreaterThanOrEqual(1);

    await privacyCard.getByRole('button', { name: 'Delete All My Data' }).click();
    await privacyCard.getByRole('button', { name: 'Yes, Permanently Delete All' }).click();
    await expect(privacyCard.locator('.alert-success')).toContainText('Deleted personal records:');
    await expect(getMetricValue(privacyCard, 'History Trips')).toHaveText('0');

    // Assert History & Saved returns to empty state
    await page.getByRole('tab', { name: 'History & Saved' }).click();
    const emptiedHistorySection = page.locator('section.card', {
      has: page.getByRole('heading', { name: 'Opt-In Trip History' }),
    });
    await expect(emptiedHistorySection).toContainText('0 trips');
    await expect(emptiedHistorySection).toContainText('No opt-in trip history entries stored.');
    await expect(emptiedHistorySection.locator('.history-card')).toHaveCount(0);
  });
});
