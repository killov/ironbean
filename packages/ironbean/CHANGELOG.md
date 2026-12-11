# ironbean

## 1.1.2
- fix: `inject`/`inject.lazy` outside `@component` (`allowInjectOutsideComponent`) resolves from plugin context (`getContextForClassInstance`) before falling back to the base container
- `IPlugin.getContextForClassInstance` instance parameter is optional - with `allowInjectOutsideComponent` plugins are called with `undefined`, plugin must not access the instance unchecked

## 1.1.1
- fix: plugin registered before the base container is created (e.g. ironbean-react on import) no longer gets dropped

## 1.1.0
- `@autowired` deprecated in favor of `inject.lazy` - does not work with `useDefineForClassFields: true`, container now throws instead of returning undefined
- `ironbeanSettings.allowInjectOutsideComponent` - allow inject in non-component classes

## 1.0.23
- `createConfig` - typed configuration schema with DependencyToken integration
- fix config type recursion and token naming

## 1.0.22
class token automocking by classType

## 1.0.21
fixes for E6 environment

## 1.0.20
upgrade typescript to 4.9

## 1.0.19
inject(type) function
inject.lazy(type) function

## 1.0.18
reflect-metadata@0.2.1

## 1.0.17
plugins bug fixed

## 1.0.16
support abstract classes

## 1.0.15
createBaseApplicationContext

## 1.0.14
Fixed is class factory predicate

## 1.0.13
Support parameter decorator for constructor

## 1.0.12
Testing - enable automock for class component after mark by enableMock()

## 1.0.11
Fixed lazy component postConstruct useless call
Fixed @type decorator for a build that does not support emit decorator metadata

## 1.0.1O
Documentation

## 1.0.9
Documentation

## 1.0.8
- Dependency tokens over class extend
- preparation code splitting for testing
- preparation code for async dependencies
- take setClassType() for automocking in testing
- automocking for dependency tokens over class extend

## 1.0.7
- Scope.getDefault()
- Scope.isParent(scope: Scope)

## 1.0.6
- API - registerPlugin
- API - createComponentContext
- take clear method

## 1.0.5
- storing data only for component
- scope type removed
- collection components
- lazy collection components
- lazy collection components for constructor
- load plugins from container

## 1.0.4
- set mock factory without component
- autowired cache fix
- unknown dependency mock
- support DependencyToken for useBean

## 1.0.3
- support @lazy for @autowired
- createOrGetParentContext method on context

## 1.0.2

- fix @type decorator
- constructor @lazy support
- circular dependency check
- @type allow dependency token in callback

## 1.0.1

- component performance
- scopes refactor
