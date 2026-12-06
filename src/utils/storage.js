import AsyncStorage from '@react-native-async-storage/async-storage';
import { content } from '../data/content';

const SAVED_KEY       = 'noor_saved_cards';
const HINTS_SHOWN_KEY = 'noor_hints_shown';

const CARDS_BY_ID = new Map(content.map((c) => [c.id, c]));

// Saved cards are stored as full copies. Resolve them against the current
// content so corrections reach saved lists, and cards removed from the app
// (e.g. after failing source verification) disappear from them too.
export async function getSavedCards() {
  try {
    const json = await AsyncStorage.getItem(SAVED_KEY);
    const saved = json ? JSON.parse(json) : [];
    return saved.map((c) => CARDS_BY_ID.get(c.id)).filter(Boolean);
  } catch { return []; }
}

export async function saveCard(card) {
  try {
    const existing = await getSavedCards();
    const already  = existing.find((c) => c.id === card.id);
    if (already) return;
    await AsyncStorage.setItem(SAVED_KEY, JSON.stringify([...existing, card]));
  } catch {}
}

export async function unsaveCard(cardId) {
  try {
    const existing = await getSavedCards();
    await AsyncStorage.setItem(SAVED_KEY, JSON.stringify(existing.filter((c) => c.id !== cardId)));
  } catch {}
}

export async function isCardSaved(cardId) {
  try {
    const existing = await getSavedCards();
    return existing.some((c) => c.id === cardId);
  } catch { return false; }
}

export async function getHintsShown() {
  try {
    const val = await AsyncStorage.getItem(HINTS_SHOWN_KEY);
    return val === 'true';
  } catch { return false; }
}

export async function setHintsShown() {
  try {
    await AsyncStorage.setItem(HINTS_SHOWN_KEY, 'true');
  } catch {}
}
