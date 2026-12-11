import {ComponentContainer, containerStorage, Dependency, getContextFromPlugins, ironbeanSettings, LazyToken} from "./internals";

export function inject<T>(dependency: Dependency<T>): T {
    const container = containerStorage.currentComponentContainer;
    if (container !== undefined) {
        return container.getBean(dependency);
    }
    if (!ironbeanSettings.allowInjectOutsideComponent) {
        throw new Error("Function inject is allowed in constructor of @component only. Set ironbeanSettings.allowInjectOutsideComponent = true to allow it in other classes.")
    }
    // Plugin (napr. SSR request scope) ma prednost pred zakladnim containerem, stejne jako u @autowired,
    // jinak by se soubezne requesty prolinaly v jednom containeru.
    const context = getContextFromPlugins(undefined);
    if (context !== undefined) {
        return context.getBean(dependency);
    }
    // Pro tridy mimo container (povolene pres ironbeanSettings) resolvujeme
    // ze zakladniho containeru, stejne jako to delal @autowired.
    return new ComponentContainer(containerStorage.getOrCreateBaseContainer()).getBean(dependency);
}

inject.lazy = function<T>(dependency: Dependency<T>): T {
    return inject(LazyToken.create(dependency));
}