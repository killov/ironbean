import {ComponentContext, containerStorage, Dependency, DependencyToken, take} from "./internals";

export interface IPlugin {
    getContextForClassInstance?(instance?: object): ComponentContext|undefined;
}

export function registerPlugin(plugin: Dependency<IPlugin>): void {
    take(PluginToken).bindTo(plugin);
    containerStorage.reloadPlugins();
}

export function getContextFromPlugins(instance?: object): ComponentContext|undefined {
    for (let plugin of containerStorage.plugins) {
        if (plugin.getContextForClassInstance) {
            const context = plugin.getContextForClassInstance(instance);
            if (context) {
                return context;
            }
        }
    }

    return undefined;
}

export const PluginToken = DependencyToken.create<IPlugin>("plugin")