import {
    ApplicationContext,
    autowired,
    component,
    ComponentContext,
    ComponentType, createBaseApplicationContext,
    destroyContext,
    getBaseApplicationContext,
    inject,
    ironbeanSettings,
    scope,
    Scope
} from "../src";
import {AsyncLocalStorage} from "async_hooks";
import {Container} from "../src/container";
import {nativeFieldEmit} from "./emitMode";
import {containerStorage} from "../src/containerStorage";
import {LazyToken} from "../src/lazy";
import {createComponentContext, IPlugin, registerPlugin} from "../src/api";

const itAutowired = nativeFieldEmit ? it.skip : it;

describe("api", () => {
    let applicationContext: ApplicationContext;

    beforeEach(() => {
        applicationContext = getBaseApplicationContext();
        expectDependenciesCount(2);
    })

    afterEach(() => {
        expect(containerStorage.currentComponentContainer).toBe(undefined)
        containerStorage.dispose();
        destroyContext();
    });

    function expectDependenciesCount(dependenciesCount: number) {
        expect(applicationContext.getBean(Container).countOfDependencies()).toBe(dependenciesCount);
    }

    itAutowired("createComponentContext", () => {
        @component(ComponentType.Prototype)
        class a {
            test = "sa";
        }

        @component
        class b {
            @autowired a!: a;
        }

        const context = createComponentContext(applicationContext);

        expect(context.getBean(a)).toBe(context.getBean(a));
        expect(applicationContext.getBean(b)).toBe(context.getBean(b));
    });

    it("createComponentContext - inject", () => {
        @component(ComponentType.Prototype)
        class a {
            test = "sa";
        }

        @component
        class b {
            a = inject.lazy(a);
        }

        const context = createComponentContext(applicationContext);

        expect(context.getBean(a)).toBe(context.getBean(a));
        expect(applicationContext.getBean(b)).toBe(context.getBean(b));
    });

    itAutowired("plugin getContextForClassInstance", () => {
        @component
        class Plugin implements IPlugin {
            componentContext: ComponentContext;

            constructor(context: ApplicationContext) {
                this.componentContext = createComponentContext(context)
            }

            getContextForClassInstance(Class: object): ComponentContext | undefined {
                return this.componentContext;
            }
        }

        registerPlugin(Plugin);

        @component(ComponentType.Prototype)
        class a {
            test = "sa";
        }

        @component(ComponentType.Prototype)
        class b {
            @autowired a!: a;
        }

        expect(applicationContext.getBean(b).a).toBe(applicationContext.getBean(b).a);
    });

    itAutowired("plugins for prototype storage mode", () => {
        containerStorage.dispose();

        applicationContext = createBaseApplicationContext();
        @component
        class Plugin implements IPlugin {
            componentContext: ComponentContext;

            constructor(context: ApplicationContext) {
                this.componentContext = createComponentContext(context)
            }

            getContextForClassInstance(Class: object): ComponentContext | undefined {
                return this.componentContext;
            }
        }

        registerPlugin(Plugin);

        @component(ComponentType.Prototype)
        class a {
            test = "sa";
        }

        @component(ComponentType.Prototype)
        class b {
            @autowired a!: a;
        }

        expect(applicationContext.getBean(b).a).toBe(applicationContext.getBean(b).a);
    });

    it("plugin registered before base container is created stays active", () => {
        // ironbean-react registruje plugin pri importu modulu, drive nez existuje container
        containerStorage.dispose();
        destroyContext();

        @component
        class Plugin implements IPlugin {
            getContextForClassInstance(): ComponentContext | undefined {
                return undefined;
            }
        }

        registerPlugin(Plugin);

        // vytvoreni base containeru az po registraci nesmi plugin zahodit
        const context = getBaseApplicationContext();

        expect(containerStorage.plugins.length).toBe(1);
        expect(context.getBean(Plugin)).toBe(context.getBean(Plugin));
    });

    describe("inject outside component with plugin", () => {
        const requestScope = Scope.create("request");
        let pluginContext: ComponentContext|undefined;
        let resolvePluginContext: () => ComponentContext|undefined;
        let pluginCalls: number;

        @component(ComponentType.Prototype)
        class A {
            test = "sa";
        }

        @component
        @scope(requestScope)
        class RequestData {
            test = "sa";
        }

        class Holder {
            a = inject(A);
        }

        class LazyHolder {
            data = inject.lazy(RequestData);
        }

        function createRequestContext(): ComponentContext {
            return createComponentContext(applicationContext.createOrGetParentContext(requestScope));
        }

        beforeEach(() => {
            pluginContext = undefined;
            resolvePluginContext = () => pluginContext;
            pluginCalls = 0;

            @component
            class Plugin implements IPlugin {
                getContextForClassInstance(): ComponentContext | undefined {
                    pluginCalls++;
                    return resolvePluginContext();
                }
            }

            registerPlugin(Plugin);
            ironbeanSettings.allowInjectOutsideComponent = true;
        });

        afterEach(() => {
            ironbeanSettings.allowInjectOutsideComponent = false;
        });

        it("inject resolves from plugin context", () => {
            pluginContext = createComponentContext(applicationContext);

            const holder = new Holder();

            expect(pluginCalls).toBe(1);
            // prototype je v ramci jednoho ComponentContaineru sdileny, v globalnim fallbacku pokazde novy
            expect(holder.a).toBe(pluginContext.getBean(A));
            expect(new Holder().a).toBe(holder.a);
        });

        it("inject.lazy resolves from plugin context", () => {
            pluginContext = createRequestContext();

            const holder = new LazyHolder();

            expect(pluginCalls).toBe(1);
            pluginContext.getBean(RequestData).test = "zmena";
            expect(holder.data.test).toBe("zmena");
        });

        it("plugin without context falls back to base container", () => {
            @component
            class Singleton {
                test = "sa";
            }

            class SingletonHolder {
                a = inject(Singleton);
                prototype = inject(A);
            }

            const holder = new SingletonHolder();

            expect(pluginCalls).toBe(2);
            expect(holder.a).toBe(applicationContext.getBean(Singleton));
            expect(new SingletonHolder().prototype).not.toBe(holder.prototype);
        });

        it("plugin is not asked when inject outside component is disabled", () => {
            pluginContext = createComponentContext(applicationContext);
            ironbeanSettings.allowInjectOutsideComponent = false;

            expect(() => {
                new Holder();
            }).toThrowError("Function inject is allowed in constructor of @component only.");
            expect(pluginCalls).toBe(0);
        });

        it("plugin is not asked inside component", () => {
            pluginContext = createComponentContext(applicationContext);

            @component
            class B {
                a = inject(A);
            }

            const b = applicationContext.getBean(B);

            expect(pluginCalls).toBe(0);
            expect(b.a).not.toBe(pluginContext.getBean(A));
        });

        it("concurrent requests resolve inject.lazy from own plugin context", () => {
            // SSR: plugin vraci context aktualniho requestu, requesty se prolinaji pres await
            const requestStorage = new AsyncLocalStorage<ComponentContext>();
            resolvePluginContext = () => requestStorage.getStore();

            function request(name: string, delay: number): Promise<ComponentContext> {
                const context = createRequestContext();

                return requestStorage.run(context, () => {
                    const holder = new LazyHolder();

                    return new Promise<void>(resolve => setTimeout(resolve, delay))
                        .then(() => {
                            holder.data.test = name;
                            return context;
                        });
                });
            }

            return Promise.all([request("first", 20), request("second", 5)]).then(([first, second]) => {
                expect(first.getBean(RequestData)).not.toBe(second.getBean(RequestData));
                expect(first.getBean(RequestData).test).toBe("first");
                expect(second.getBean(RequestData).test).toBe("second");
            });
        });

        it("QA: plugin gets undefined instance, inject and inject.lazy stay in own request after await", async () => {
            const requestStorage = new AsyncLocalStorage<ComponentContext>();
            const instances: Array<object|undefined> = [];

            @component
            class SsrPlugin implements IPlugin {
                getContextForClassInstance(instance?: object): ComponentContext | undefined {
                    instances.push(instance);
                    return requestStorage.getStore();
                }
            }
            registerPlugin(SsrPlugin);

            class Service {
                eager = inject(RequestData);
                lazyData = inject.lazy(RequestData);
            }

            const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
            const order: string[] = [];

            async function request(name: string, before: number, after: number) {
                const context = createRequestContext();
                return requestStorage.run(context, async () => {
                    await tick(before);
                    const service = new Service();
                    order.push("new " + name);
                    await tick(after);
                    service.lazyData.test = name;
                    order.push("lazy " + name);
                    return {context, service};
                });
            }

            const [r1, r2] = await Promise.all([request("r1", 0, 30), request("r2", 10, 0)]);

            // requesty se opravdu prolnuly: r2 vytvoril i dokoncil mezi new a lazy r1
            expect(order).toEqual(["new r1", "new r2", "lazy r2", "lazy r1"]);
            expect(r1.service.eager).toBe(r1.context.getBean(RequestData));
            expect(r2.service.eager).toBe(r2.context.getBean(RequestData));
            expect(r1.service.eager).not.toBe(r2.service.eager);
            expect(r1.context.getBean(RequestData).test).toBe("r1");
            expect(r2.context.getBean(RequestData).test).toBe("r2");
            // globalni kontejner zustal netknuty
            expect(applicationContext.createOrGetParentContext(requestScope).getBean(RequestData).test).toBe("sa");
            // inject mimo @component vola plugin s instance === undefined
            expect(instances.length).toBeGreaterThan(0);
            instances.forEach(i => expect(i).toBeUndefined());

            // mimo request (store undefined) -> globalni kontejner jako dosud
            @component
            class GlobalSingleton {}
            class Outside {
                s = inject(GlobalSingleton);
            }
            expect(new Outside().s).toBe(applicationContext.getBean(GlobalSingleton));
        });
    });

    it("LazyToken resolves through ComponentContext.getBean", () => {
        const requestScope = Scope.create("request");

        @component
        @scope(requestScope)
        class A {
            test = "sa";
        }

        @component(ComponentType.Prototype)
        @scope(requestScope)
        class B {
            a = inject.lazy(A);
        }

        const context = createComponentContext(applicationContext.createOrGetParentContext(requestScope));
        const lazyA = context.getBean(LazyToken.create(A));
        const b = context.getBean(B);

        context.getBean(A).test = "zmena";

        expect(lazyA.test).toBe("zmena");
        expect(b.a.test).toBe("zmena");
        expect(applicationContext.createOrGetParentContext(requestScope).getBean(A).test).toBe("sa");
    });

});
