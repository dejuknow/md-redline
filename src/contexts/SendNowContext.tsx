import { createContext, useContext } from 'react';

/**
 * Sends one comment of the open file to the agent of its review right away, by its id,
 * without the others that wait for the review's own Send. Null where there is no such
 * review: a comment box then has the one button it always had.
 */
export const SendNowContext = createContext<((commentId: string) => void) | null>(null);

export const useSendNow = () => useContext(SendNowContext);
