import {
	type ComponentType,
	type LazyExoticComponent,
	useCallback,
	useState,
} from "react";

/** `reset` must clear the caller's cached load so `create` issues a fresh import. */
// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's own constraint
export function useLazyWithRetry<C extends ComponentType<any>>(
	create: () => LazyExoticComponent<C>,
	reset: () => void,
): [LazyExoticComponent<C>, () => void] {
	const [component, setComponent] = useState(create);
	const retry = useCallback(() => {
		reset();
		setComponent(create());
	}, [create, reset]);
	return [component, retry];
}
